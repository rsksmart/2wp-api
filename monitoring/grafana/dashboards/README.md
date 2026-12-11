# Dashboards

Grafana loads every `*.json` dashboard in this folder on start and rereads it
every 30s. Subfolders become Grafana folders.

- `2wp-api.json`: the service dashboard. Its metrics are listed in
  [`docs/metrics.md`](../../../docs/metrics.md).

## Changing a dashboard

1. Edit it in Grafana (`http://localhost:3001`). UI saves are allowed, but they
   only live in the `grafana-data` volume until exported.
2. Export it with **Export > Export as JSON** and **Export for sharing
   externally** on, so datasources stay as the `DS_PROMETHEUS` and `DS_LOKI`
   variables and the same JSON imports on the shared infra.
3. Replace the file here, keeping the `uid`, so links and provisioning keep
   pointing at the same dashboard.

Queries filter on `job="$job"`. Locally the job is `local_2wp_api`, set in
`monitoring/prometheus/prometheus.yml`.
