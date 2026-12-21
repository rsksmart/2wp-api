# 2wp-api Helm chart

| Chart | Deploys |
|---|---|
| `helm/` (`2wp-api`) | API Deployment (`--appmode=API`) with NodePort Service, optional TargetGroupBinding / PDB / HPA; sync daemon Deployment (`--appmode=DAEMON`, always one replica); shared ConfigMap; ExternalSecret |
| `helm/charts/mongodb/` | Single-node MongoDB StatefulSet on EBS; the application user is created at first start |

The subchart is vendored under `charts/` and also installs on its own. Set
`mongodb.enabled=false` to use a database managed outside the cluster.

## Prerequisites

Provisioned by `environments/twowp-app/2wp-api/k8s/<env>` in iac-ng:

- EKS cluster with the AWS Load Balancer Controller, External Secrets Operator
  and EBS CSI driver (`gp3` StorageClass)
- the namespace and its `<namespace>-secret-store` SecretStore
- Parameter Store entries under `/<cluster>/<namespace>/` (`tofu output ssm_secret_paths`);
  every entry is seeded with `PLACEHOLDER` and must hold a real value before install
- an ALB target group (`tofu output loadbalancer`)

## Deploy

Building and deploying are separate workflows:

1. **`build-image.yml`** runs only when a release is published (no manual runs) and
   knows nothing about environments. It validates the tag
   (`vX.Y.Z` or `vX.Y.Z-rc[.N]`; rc tags must be on `qa`, final tags on `main` or
   `hotfix/*`, see `release-tag.yml`), builds a linux/amd64 + linux/arm64 image and
   pushes it as `:<commit sha>` and `:<release tag>` to every configured registry:
   - GHCR: `vars.GHCR_IMAGE`, default `ghcr.io/<owner>/<repo>`; set it to `none` to skip it.
     Devs pull images from here.
   - ECR: `secrets.ECR_REGISTRY` + `vars.ECR_REPOSITORY`, pushed with
     `secrets.ECR_PUSH_ROLE_ARN` in `vars.AWS_REGION`. The clusters pull from here.

   All of these are repository-level, not per environment.
2. Once the image is pushed, the build dispatches **`deploy.yml`** on the tag with
   the environment the release maps to, and deploy rolls that cluster:

| Release | Tag | Cluster / GitHub Environment |
|---|---|---|
| pre-release | `vX.Y.Z-rc[.N]` | `atlas-staging-testnet` / `staging-testnet` |
| full release | `vX.Y.Z-rc[.N]` | `atlas-testnet` / `testnet` |
| pre-release | `vX.Y.Z` | `atlas-staging-mainnet` / `staging-mainnet` |
| full release | `vX.Y.Z` | `atlas-mainnet` / `mainnet` |

After a successful rollout the image is tagged with the environment name
(`:staging-testnet`, `:testnet`, ...) in both registries, so the registry shows
what runs where.

To deploy by hand, run **Deploy** from the Actions tab, choose a release tag as the
ref and the environment from the list. The tag type must match (rc → `*testnet`,
final → `*mainnet`) and the image must already be built, which happens when the
release is published.

App configuration (the chart's `env` map) lives in the `env:` block of
`values-<env>.yaml` as `"${NAME}"` placeholders. At deploy time each one is filled
from the GitHub Environment variable of the same name, e.g. `RSK_NODE_HOST`, and an
unset one fails the deploy. To add an app variable, add `NAME: "${NAME}"` to the
values file and create the variable in the environment; the workflow doesn't change.
Keys left out of the file fall back to `values.yaml`. Each environment also holds
`AWS_REGION`, `EKS_CLUSTER`, `ECR_REPOSITORY` (variables) and `DEPLOY_ROLE_ARN`,
`ECR_REGISTRY` (secrets).

Each cluster runs one release in the `2wp-api` namespace, configured by
`values-<env>.yaml`. The examples below use staging-testnet;
swap the suffix for the other clusters.

From a workstation, e.g. to try a chart change before cutting a release. Export the
app variables first and fill the placeholders with `envsubst`, since the values are
not in the repo:

```sh
aws-vault exec iov-twowp-app -- aws eks update-kubeconfig --name atlas-staging-testnet --region us-east-1

helm dependency build ./helm
envsubst < ./helm/values-staging-testnet.yaml > /tmp/values-staging-testnet.yaml
account=$(aws-vault exec iov-twowp-app -- aws sts get-caller-identity --query Account --output text)
aws-vault exec iov-twowp-app -- \
  helm upgrade --install 2wp-api ./helm -n 2wp-api -f /tmp/values-staging-testnet.yaml \
    --set global.awsAccountId="$account" \
    --set image.registry="$account.dkr.ecr.us-east-1.amazonaws.com" \
    --set api.image.tag=staging-testnet --set daemon.image.tag=staging-testnet
```

The account ID stays out of the repo: ARNs in the values files reference
`global.awsAccountId`, and rendering fails if it's unset. CI takes it from
`sts get-caller-identity` under the deploy role.

Prefix the `kubectl` and `helm` commands below with `aws-vault exec iov-twowp-app --`,
or open a shell with `aws-vault exec iov-twowp-app` first.

Verify:

```sh
kubectl get externalsecret,pods,targetgroupbinding -n 2wp-api
kubectl port-forward -n 2wp-api svc/twowp-api-staging-testnet 3000:3000 &
curl -s localhost:3000/health | jq
```

## Logs

Workloads are labelled by component (`api`, `daemon`, `database`):

```sh
# API (follow, JSON lines)
kubectl logs -n 2wp-api deploy/twowp-api-staging-testnet -f

# sync daemon
kubectl logs -n 2wp-api deploy/twowp-api-staging-testnet-daemon -f

# MongoDB
kubectl logs -n 2wp-api mongodb-0 -f

# everything in the release, prefixed by pod
kubectl logs -n 2wp-api -l app.kubernetes.io/instance=2wp-api -f --prefix --max-log-requests 10

# only errors and warnings from the API and the daemon
kubectl logs -n 2wp-api -l app.kubernetes.io/name=twowp-api -f --prefix \
  | grep -E '"level":"(error|warn)"'

# the previous container's log after a restart
kubectl logs -n 2wp-api deploy/twowp-api-staging-testnet --previous
```

Readable output: pipe through `jq -r '[.timestamp,.level,.name,(.message // .errorMessage)] | @tsv'`.

Sync progress (the daemon writes one `syncstatuses` document per RSK block):

```sh
kubectl exec -n 2wp-api mongodb-0 -- sh -c 'mongosh --quiet \
  -u "$MONGO_APP_USERNAME" -p "$MONGO_APP_PASSWORD" --authenticationDatabase rsk rsk \
  --eval "db.syncstatuses.find().sort({rskBlockHeight:-1}).limit(1).next().rskBlockHeight"'
```

Compare with `rskNode.lastRskBlockNumber` from `/health`.

## Configuration

`values.yaml` holds the defaults; `values-<env>.yaml` only what differs, with app
variable values as placeholders filled from the GitHub Environment. The
`env` map is rendered into one ConfigMap for both workloads and should contain
exactly the variables the application reads. Passwords come from Parameter
Store through `externalSecrets.apiSecrets` (API) and
`mongodb.externalSecrets.secrets` (database); one missing parameter fails the
whole Secret and the pods with it.

Names: `nameOverride` defaults to `twowp-api` because Service names cannot
start with a digit; `envSuffix` is appended so several environments can share
a cluster. The MongoDB Service is always `mongodb`, so
`RSK_DB_CONNECTION_HOST` is the same in every environment.

## Operations

- **Password rotation**: the application user is created only on an empty
  volume. After changing `rsk-db-connection-password` in Parameter Store, also
  run `db.changeUserPassword()` in MongoDB.
- **Sync start block**: `SYNC_INITIAL_BLOCK_*` is read only on an empty
  database; changing it later has no effect until the sync-status collection
  is dropped.
- **Data**: the PVC outlives `helm uninstall`; delete
  `data-mongodb-0` by hand when the data is no longer wanted.
- **Rollouts**: the app handles SIGINT but not SIGTERM, so every pod waits out
  `terminationGracePeriodSeconds` on a rollout.
