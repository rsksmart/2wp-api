import {inject} from '@loopback/core';
import { BridgeEvent } from '@rsksmart/bridge-transaction-parser';
import * as bitcoin from 'bitcoinjs-lib';
import Web3 from 'web3';
import {getLogger, Logger} from '../utils/logger';
import {
  BRIDGE_EVENTS,
  PEGOUT_ROUTE_METHODS,
  PEGOUT_ROUTE_SELECTORS,
} from '../utils/bridge-utils';
import FilteredBridgeTransactionProcessor from './filtered-bridge-transaction-processor';
import { BridgeDataFilterModel } from '../models/bridge-data-filter.model';
import { PegoutStatusDataService } from './pegout-status-data-services/pegout-status-data.service';
import ExtendedBridgeTx from './extended-bridge-tx';
import { PegoutStatuses, PegoutStatusDbDataModel } from '../models/rsk/pegout-status-data-model';
import { ServicesBindings } from '../dependency-injection-bindings';
import {BridgeService} from './bridge.service';
import * as constants from '../constants';
import {ensure0x, ensureRskHashLength, remove0x} from '../utils/hex-utils';
import { PegoutStatusBuilder } from './pegout-status/pegout-status-builder';
import {ExtendedBridgeEvent} from "../models/types/bridge-transaction-parser";
import { sha256 } from '../utils/sha256-utils';
import { FullRskTransaction } from '../models/rsk/full-rsk-transaction.model';
import {createRskWeb3} from '../utils/rsk-web3';

export class PegoutDataProcessor implements FilteredBridgeTransactionProcessor {
  private logger: Logger;
  private pegoutStatusDataService: PegoutStatusDataService;
  private bridgeService: BridgeService;

  constructor(
    @inject(ServicesBindings.PEGOUT_STATUS_DATA_SERVICE)
    pegoutStatusDataService: PegoutStatusDataService,
    @inject(ServicesBindings.BRIDGE_SERVICE)
    bridgeService: BridgeService) {
    this.logger = getLogger('pegoutDataProcessor');
    this.pegoutStatusDataService = pegoutStatusDataService;
    this.bridgeService = bridgeService;
  }

  /**
   * The methods this processor indexes, derived from `PEGOUT_ROUTE_SELECTORS`
   * rather than restated here. The HTTP pegout route refuses to decode anything
   * outside that set, and two hand-written copies of the list would drift —
   * silently, since a missing selector stops indexing a method rather than
   * failing loudly.
   */
  getFilters(): BridgeDataFilterModel[] {
    return [...PEGOUT_ROUTE_SELECTORS].map(
      signature => new BridgeDataFilterModel(signature),
    );
  }

  async process(extendedBridgeTx: ExtendedBridgeTx): Promise<void> {
    try {
      this.logger.debug({method: 'process', txHash: extendedBridgeTx.txHash}, 'Got tx');
      const events: BridgeEvent[] = extendedBridgeTx.events;

      if (!this.isMethodAccepted(extendedBridgeTx)) {
        return this.logger.warn({method: 'process'}, 'Received a method not accepted');
      }
      // Pegout request accepted
      if(this.hasReleaseRequestReceivedEvent(events)) {
        this.logger.debug({method: 'process'}, 'Found a release_request_received event, processing');
        await this.processReleaseRequestReceivedStatus(extendedBridgeTx);
      }

      // Pegout request rejected
      if(this.hasReleaseRequestRejectedEvent(events)) {
        this.logger.debug({method: 'process'}, 'Found a release_request_rejected event, processing');
        await this.processReleaseRequestRejectedStatus(extendedBridgeTx);
      }

      if(this.hasBatchPegoutEvent(events)) {
        this.logger.debug({method: 'process'}, 'Found a batch_pegout_created event, processing');
        await this.processBatchPegouts(extendedBridgeTx);
      } else  if(this.hasReleaseRequestedEvent(events)) {
        // Pegout created (individual pegout) [pre HOP]
        this.logger.debug({method: 'process'}, 'Found a release_requested event, processing');
        await this.processIndividualPegout(extendedBridgeTx);
      }

      // Pegout confirmed and waiting for signatures
      if(this.hasPegoutConfirmedEvent(events)) {
        this.logger.debug({method: 'process'}, 'Found a pegout_confirmed event, processing');
        await this.processPegoutConfirmedStatus(extendedBridgeTx);
      }

      // Pegout fully processed
      if(this.hasReleaseBtcEvent(events)) {
        this.logger.debug({method: 'process'}, 'Found a release_btc event, processing');
        return await this.processSignedStatusByRtx(extendedBridgeTx);
      }

    } catch (e) {
      this.logger.error({method: 'process', err: e}, 'Error processing pegout');
    }
  }

  private hasReleaseRequestReceivedEvent(events: BridgeEvent[]): boolean {
    return events.some(event => event.name === BRIDGE_EVENTS.RELEASE_REQUEST_RECEIVED);
  }

  private hasReleaseRequestRejectedEvent(events: BridgeEvent[]): boolean {
    return events.some(event => event.name === BRIDGE_EVENTS.RELEASE_REQUEST_REJECTED);
  }

  private hasReleaseRequestedEvent(events: BridgeEvent[]): boolean {
    return events.some(event => event.name === BRIDGE_EVENTS.RELEASE_REQUESTED);
  }

  private hasUpdateCollectionsEvent(events: BridgeEvent[]): boolean {
    return events.some(event => event.name === BRIDGE_EVENTS.UPDATE_COLLECTIONS);
  }

  private hasReleaseBtcEvent(events: BridgeEvent[]): boolean {
    return events.some(event => event.name === BRIDGE_EVENTS.RELEASE_BTC);
  }

  private hasBatchPegoutEvent(events: BridgeEvent[]): boolean  {
    return events.some(event => event.name === BRIDGE_EVENTS.BATCH_PEGOUT_CREATED);
  }

  private hasPegoutConfirmedEvent(events: BridgeEvent[]): boolean {
    return events.some(event => event.name === BRIDGE_EVENTS.PEGOUT_CONFIRMED);
  }

  private async processSignedStatusByRtx(extendedBridgeTx: ExtendedBridgeTx): Promise<void>  {
    const events: ExtendedBridgeEvent[] = extendedBridgeTx.events as ExtendedBridgeEvent[];
    const releaseBTCEvent = events.find(event => event.name === BRIDGE_EVENTS.RELEASE_BTC);

    if(!releaseBTCEvent) {
      return;
    }
    this.logger.debug({method: 'processSignedStatusByRtx', txHash: extendedBridgeTx.txHash}, 'Started');

    const rawTx = remove0x(<string> releaseBTCEvent.arguments.btcRawTransaction);
    const parsedBtcTransaction = bitcoin.Transaction.fromHex(rawTx);

    let btcNetwork = bitcoin.networks.testnet;
    const network = process.env.NETWORK ?? constants.NETWORK_TESTNET;

    if(network === constants.NETWORK_MAINNET){
      btcNetwork = bitcoin.networks.bitcoin;
    }
    const batchPegoutCreationTx = releaseBTCEvent.arguments.releaseRskTxHash;

    for(let output of parsedBtcTransaction.outs) {
      const address = bitcoin.address.fromOutputScript(output.script, btcNetwork);

      const dbPegout = await this.pegoutStatusDataService.getPegoutByRecipientAndCreationTx(address, batchPegoutCreationTx);
      if(!dbPegout || dbPegout.length !== 1 ) {
        this.logger.debug({method: 'processSignedStatusByRtx', address, batchPegoutCreationTx}, 'Not found any pegout related to this output');
        continue;
      }
      const [thePegout] = dbPegout;
      this.logger.debug({method: 'processSignedStatusByRtx', originatingRskTxHash: thePegout.originatingRskTxHash}, 'Found a pegout to be released');

      this.logPegoutData(thePegout);

      const newPegoutStatus = PegoutStatusDbDataModel.clonePegoutStatusInstance(thePegout);
      newPegoutStatus.setRskTxInformation(extendedBridgeTx);
      newPegoutStatus.btcRawTransaction = rawTx;
      newPegoutStatus.btcTxHash = parsedBtcTransaction.getHash().toString('hex');
      newPegoutStatus.isNewestStatus = true;
      newPegoutStatus.status = PegoutStatuses.RELEASE_BTC;
      newPegoutStatus.valueInSatoshisToBeReceived = output.value;
      newPegoutStatus.feeInSatoshisToBePaid = newPegoutStatus.valueRequestedInSatoshis - newPegoutStatus.valueInSatoshisToBeReceived;
      newPegoutStatus.btcRawTxInputsHash = this.getInputsHash(parsedBtcTransaction);
      newPegoutStatus.rskTxHash = `${extendedBridgeTx.txHash}___${thePegout.batchPegoutIndex}`;

      this.logPegoutData(newPegoutStatus);
      this.logger.debug({method: 'processSignedStatusByRtx'}, 'PegOut being released');
      try {
        thePegout.isNewestStatus = false;
        await this.save(thePegout);
        await this.save(newPegoutStatus);
      } catch(e) {
        this.logger.warn({method: 'processSignedStatusByRtx', err: e}, 'There was a problem with the storage');
      }
    }
  }

  private async processBatchPegouts(extendedBridgeTx: ExtendedBridgeTx): Promise<void> {
    this.logger.debug({method: 'processBatchPegouts', txHash: extendedBridgeTx.txHash}, 'Started');
    const events: ExtendedBridgeEvent[] = extendedBridgeTx.events as ExtendedBridgeEvent[];
    const batchPegoutsEvent = events.find(event => event.name === BRIDGE_EVENTS.BATCH_PEGOUT_CREATED);

    if(!batchPegoutsEvent) {
      return;
    }

    const btcTxHash = <string> batchPegoutsEvent.arguments.btcTxHash;
    /**
     * RSKIP271 - Pegout batching defines the event batch_pegout_created
     * It also establishes that the argument releaseRskTxHashes is a concatenation of all the originating Rootstock tx hashes of the pegout requests.
     * Slice the releaseRskTxHashes argument every 64 characters to get the originating tx hash and process them individually
     **/
    let eventData = remove0x(batchPegoutsEvent.arguments.releaseRskTxHashes);
    const batchSize = eventData.length / 64;
    let matched = 0;
    let skipped = 0;
    this.logger.info({method: 'processBatchPegouts', txHash: extendedBridgeTx.txHash, blockNumber: extendedBridgeTx.blockNumber, btcTxHash, batchSize}, 'Processing batch pegout members');
    let index = 0;
    while(eventData != '') {
      const hashData = eventData.slice(0, 64);
      const originatingRskTxHash = ensure0x(hashData);
      this.logger.debug({method: 'processBatchPegouts', txHash: extendedBridgeTx.txHash, originatingRskTxHash}, 'Processing individual pegout creation in batch');

      const oldPegoutStatus  = await this.pegoutStatusDataService.getLastByOriginatingRskTxHashNewest(originatingRskTxHash);

      if(!oldPegoutStatus) {
        // The request predates the daemon's sync start block, so it was never indexed.
        // Skip only this member: the remaining hashes in the batch may well be in the db,
        // and the index must still advance because it maps to the btc tx output index.
        this.logger.warn({method: 'processBatchPegouts', txHash: extendedBridgeTx.txHash, originatingRskTxHash, batchPegoutIndex: index}, 'Could not find a pegout status record in the db, skipping this batch member');
        skipped++;
        eventData = eventData.replace(hashData, '');
        index++;
        continue;
      }
      matched++;

      this.logger.debug({method: 'processBatchPegouts'}, 'Got the pegout previous state from the db');

      const newClonedPegoutStatus = PegoutStatusDbDataModel.clonePegoutStatusInstance(oldPegoutStatus);
      newClonedPegoutStatus.setRskTxInformation(extendedBridgeTx);
      newClonedPegoutStatus.status = PegoutStatuses.WAITING_FOR_CONFIRMATION;
      newClonedPegoutStatus.isNewestStatus = true;
      // Many pegouts with HOP will share the same rskTxHash, so, appending the index to differentiate them
      // and make each have a unique rskTxHash that includes to which btc tx output index each pegout belongs
      newClonedPegoutStatus.rskTxHash = `${extendedBridgeTx.txHash}_${index}`;
      newClonedPegoutStatus.btcTxHash = btcTxHash;
      newClonedPegoutStatus.btcRecipientAddress = oldPegoutStatus.btcRecipientAddress;
      newClonedPegoutStatus.batchPegoutIndex = index;
      newClonedPegoutStatus.batchPegoutRskTxHash = extendedBridgeTx.txHash;

      this.logPegoutData(newClonedPegoutStatus);
      this.logger.debug({method: 'processBatchPegouts', amountInWeis: (await this.getTxFromRskTransaction(originatingRskTxHash)).valueInWeis}, 'PegOut waiting for confirmations');

      await this.addBatchValueInSatoshisToBeReceivedAndFee(newClonedPegoutStatus, extendedBridgeTx.txHash, extendedBridgeTx.blockNumber);

      try {
        // Update previous status as outdated
        oldPegoutStatus.isNewestStatus = false;
        const allPegouts = [oldPegoutStatus, newClonedPegoutStatus];
        await this.saveMany(allPegouts);
        this.logger.debug({method: 'processBatchPegouts', count: allPegouts.length}, 'Pegouts were updated');
      } catch(e) {
        this.logger.warn({method: 'processBatchPegouts', err: e}, 'There was a problem with the storage');
      }
      eventData = eventData.replace(hashData, '');
      index++;
    }

    this.logger.info({method: 'processBatchPegouts', txHash: extendedBridgeTx.txHash, batchSize, matched, skipped}, 'Finished processing batch pegout members');
  }

  private async addBatchValueInSatoshisToBeReceivedAndFee(
    pegoutStatus: PegoutStatusDbDataModel,
    txHash: string, blockNumber: number,
  ): Promise<void> {
      try {
        const bridgeState = await this.bridgeService.getBridgeState(ensure0x(blockNumber.toString(16)));
        const batchedPegout = bridgeState.pegoutsWaitingForConfirmations.find(pegout => ensureRskHashLength(pegout.rskTxHash) === remove0x(txHash));

        if(!batchedPegout) {
          this.logger.debug({method: 'addBatchValueInSatoshisToBeReceivedAndFee', txHash, originatingRskTxHash: pegoutStatus.originatingRskTxHash}, 'Did not find the batched pegout in the bridge state pegoutsWaitingForConfirmations');
          return;
        }
        this.logger.debug({method: 'addBatchValueInSatoshisToBeReceivedAndFee', txHash, originatingRskTxHash: pegoutStatus.originatingRskTxHash}, 'Got the batched pegout in the bridge state pegoutsWaitingForConfirmations');

        const parsedBtcTransaction = bitcoin.Transaction.fromHex(batchedPegout.btcRawTx);

        const output = parsedBtcTransaction.outs[pegoutStatus.batchPegoutIndex];
        pegoutStatus.valueInSatoshisToBeReceived = output.value;
        pegoutStatus.feeInSatoshisToBePaid = pegoutStatus.valueRequestedInSatoshis - pegoutStatus.valueInSatoshisToBeReceived;
        pegoutStatus.btcRawTransaction = batchedPegout.btcRawTx;
        pegoutStatus.btcRawTxInputsHash = this.getInputsHash(parsedBtcTransaction);
    } catch(e) {
      this.logger.warn({method: 'addBatchValueInSatoshisToBeReceivedAndFee', err: e}, 'Error occurred');
    }
  }

  private getInputsHash(btcTx: bitcoin.Transaction) {
    const concatenatedBtcTxInputHashes = btcTx.ins.reduce((acc, input) => `${acc}${input.hash.toString('hex')}`, '');
    return sha256(concatenatedBtcTxInputHashes);
  }

  private async processPegoutConfirmedStatus(extendedBridgeTx: ExtendedBridgeTx): Promise<void> {
    const currentBlockHeight = extendedBridgeTx.blockNumber;
    this.logger.debug({method: 'processPegoutConfirmedStatus', currentBlockHeight}, 'Current block height');
    const pegoutConfirmedEvent = extendedBridgeTx.events.find(event => event.name === BRIDGE_EVENTS.PEGOUT_CONFIRMED) as ExtendedBridgeEvent;
    const { pegoutCreationRskBlockNumber } = pegoutConfirmedEvent.arguments;
    this.logger.debug({method: 'processPegoutConfirmedStatus', pegoutCreationRskBlockNumber}, 'Pegout creation rsk block number');
    const dbPegoutsWaitingForConfirmations = await this.pegoutStatusDataService.getManyWaitingForConfirmationNewestCreatedOnBlock(pegoutCreationRskBlockNumber);
    this.logger.debug({method: 'processPegoutConfirmedStatus', count: dbPegoutsWaitingForConfirmations.length}, 'Number of pegouts waiting for confirmations');
    return this.changePegoutsToWaitingForSignatures(dbPegoutsWaitingForConfirmations, extendedBridgeTx);
  }

  private async changePegoutsToWaitingForSignatures(dbPegoutsWaitingForConfirmations: PegoutStatusDbDataModel[], extendedBridgeTx: ExtendedBridgeTx) {
    let index = 0;
    for (let oldStatus of dbPegoutsWaitingForConfirmations) {
      const newStatus = PegoutStatusDbDataModel.clonePegoutStatusInstance(oldStatus);
      newStatus.setRskTxInformation(extendedBridgeTx);
      newStatus.rskTxHash = `${extendedBridgeTx.txHash}__${index}`;
      newStatus.isNewestStatus = true;
      newStatus.status = PegoutStatuses.WAITING_FOR_SIGNATURE;
      oldStatus.isNewestStatus = false;
      try {
        await this.saveMany([oldStatus, newStatus]);
      } catch (e) {
        this.logger.warn({method: 'changePegoutsToWaitingForSignatures', err: e}, 'There was a problem with the storage');
      }
      index++;
    }
  }

  private async processIndividualPegout(extendedBridgeTx: ExtendedBridgeTx): Promise<void> {
    const events: ExtendedBridgeEvent[] = extendedBridgeTx.events as ExtendedBridgeEvent[];
    const releaseRequestedEvent = events.find(event => event.name === BRIDGE_EVENTS.RELEASE_REQUESTED);

    this.logger.debug({method: 'processIndividualPegout', txHash: extendedBridgeTx.txHash}, 'Started');

    if(!releaseRequestedEvent) {
      return;
    }

    const originatingRskTxHash = <string> releaseRequestedEvent.arguments.rskTxHash;
    const btcTxHash = <string> releaseRequestedEvent.arguments.btcTxHash;

    // TODO: Every pegout after HOP will fail to be found in this way. Consider removing this logic.
    const oldPegoutStatus = await this.pegoutStatusDataService.getLastByOriginatingRskTxHashNewest(originatingRskTxHash);

    if(!oldPegoutStatus) {
      return this.logger.warn({method: 'processIndividualPegout', originatingRskTxHash}, 'Pegout request for this pegout creation not found (most likely migration or pegin rejection). Processor will not store this pegout');
    }

    oldPegoutStatus.isNewestStatus = false;

    const newPegoutStatus: PegoutStatusDbDataModel = PegoutStatusDbDataModel.clonePegoutStatusInstance(oldPegoutStatus);
    newPegoutStatus.setRskTxInformation(extendedBridgeTx);
    newPegoutStatus.originatingRskTxHash = originatingRskTxHash;
    newPegoutStatus.btcTxHash = btcTxHash;
    newPegoutStatus.status = PegoutStatuses.WAITING_FOR_CONFIRMATION;
    newPegoutStatus.isNewestStatus = true;

    this.logPegoutData(newPegoutStatus);
    this.logger.debug({method: 'processIndividualPegout', amountInWeis: (await this.getTxFromRskTransaction(originatingRskTxHash)).valueInWeis}, 'PegOut waiting for confirmation');

    await this.addValueInSatoshisToBeReceivedAndFee(newPegoutStatus);

    try {
      await this.save(oldPegoutStatus);
      await this.save(newPegoutStatus);
    } catch(e) {
      this.logger.warn({method: 'processIndividualPegout', err: e}, 'There was a problem with the storage');
    }
  }

  private async addValueInSatoshisToBeReceivedAndFee(pegoutStatus: PegoutStatusDbDataModel): Promise<void> {
    const rskTxHash = remove0x(pegoutStatus.originatingRskTxHash);
    const bridgeState = await this.bridgeService.getBridgeState();

    this.logger.debug({method: 'addValueInSatoshisToBeReceivedAndFee', rskTxHash}, 'Searching for a pegout in the bridge state pegoutsWaitingForConfirmations');

    const pegout = bridgeState.pegoutsWaitingForConfirmations.find((pegout: any) => pegout.rskTxHash === rskTxHash);

    if(!pegout) {
      this.logger.debug({method: 'addValueInSatoshisToBeReceivedAndFee'}, 'Did not find the pegout in the bridge state pegoutsWaitingForConfirmations');
      return;
    }

    this.logger.debug(
      {method: 'addValueInSatoshisToBeReceivedAndFee', pegoutCreationBlockNumber: pegout.pegoutCreationBlockNumber},
      'Found a pegout in waiting for confirmations at block',
    );
    const parsedBtcTransaction = bitcoin.Transaction.fromHex(pegout.btcRawTx);
    const output = parsedBtcTransaction.outs.find(out => {
      const parsedBtcAddress = bitcoin.address.fromOutputScript(out.script, this.getBitcoinNetwork());
      return parsedBtcAddress === pegoutStatus.btcRecipientAddress;
    });

    if(!output) {
      this.logger.debug({method: 'addValueInSatoshisToBeReceivedAndFee', btcRecipientAddress: pegoutStatus.btcRecipientAddress}, 'Did not find an output containing the btcRecipientAddress');
      return;
    }

    pegoutStatus.valueInSatoshisToBeReceived = output.value;
    pegoutStatus.feeInSatoshisToBePaid = pegoutStatus.valueRequestedInSatoshis - pegoutStatus.valueInSatoshisToBeReceived;
    pegoutStatus.btcRawTransaction = pegout.btcRawTx;
  }

  private async processReleaseRequestReceivedStatus(extendedBridgeTx: ExtendedBridgeTx): Promise<void> {
    const events: ExtendedBridgeEvent[] = extendedBridgeTx.events as ExtendedBridgeEvent[];
    const releaseRequestReceivedEvent = events.find(event => event.name === BRIDGE_EVENTS.RELEASE_REQUEST_RECEIVED);

    if(!releaseRequestReceivedEvent) {
      return;
    }

    const status = await PegoutStatusBuilder.fillRequestReceivedStatus(extendedBridgeTx);
    this.logPegoutData(status);
    this.logger.debug({method: 'processReleaseRequestReceivedStatus', amount: releaseRequestReceivedEvent.arguments.amount}, 'New PegOut received');

    try {
      await this.save(status);
      this.logger.debug({method: 'processReleaseRequestReceivedStatus', txHash: extendedBridgeTx.txHash}, 'Tx registered');
    } catch(e) {
      this.logger.warn({method: 'processReleaseRequestReceivedStatus', err: e}, 'There was a problem with the storage');
    }
  }

  private async processReleaseRequestRejectedStatus(extendedBridgeTx: ExtendedBridgeTx): Promise<void> {
    const events: ExtendedBridgeEvent[] = extendedBridgeTx.events as ExtendedBridgeEvent[];
    const releaseRequestRejectedEvent = events.find(event => event.name === BRIDGE_EVENTS.RELEASE_REQUEST_REJECTED);

    if(!releaseRequestRejectedEvent) {
      return;
    }

   const status = await PegoutStatusBuilder.fillRequestRejectedStatus(extendedBridgeTx);
   this.logPegoutData(status);
   this.logger.debug({method: 'processReleaseRequestRejectedStatus', amount: releaseRequestRejectedEvent.arguments.amount}, 'PegOut rejected');

    try {
      await this.save(status);
      this.logger.debug({method: 'processReleaseRequestRejectedStatus', txHash: extendedBridgeTx.txHash}, 'Tx registered');
    } catch(e) {
      this.logger.warn({method: 'processReleaseRequestRejectedStatus', err: e}, 'There was a problem with the storage');
    }

  }

  private getBitcoinNetwork() {
    const envNetwork = process.env.NETWORK ?? constants.NETWORK_TESTNET;
    if(envNetwork === constants.NETWORK_MAINNET) {
      return bitcoin.networks.bitcoin;
    }
    return bitcoin.networks.testnet;
  }

  private async saveMany(pegouts: PegoutStatusDbDataModel[]) {
      for (const pegout of pegouts) {
        await this.save(pegout);
      }
 }

  private async save(pegout: PegoutStatusDbDataModel): Promise<Boolean> {
    this.logger.info(
      {method: 'save', originatingRskTxHash: pegout.originatingRskTxHash, status: pegout.status},
      'Pegout saved on the storage',
    );
    this.logPegoutData(pegout);
    return this.pegoutStatusDataService.set(pegout);
  }

  private logPegoutData(pegout: PegoutStatusDbDataModel) {
    try {
      this.logger.debug({method: 'logPegoutData', status: pegout.status}, 'Pegout data');
    }
    catch(e) {
      this.logger.error({method: 'logPegoutData', err: e}, 'There was a problem with the conversion of pegout');
    }
  }

  public async deleteByRskBlockHeight(rskBlockHeight: number) {
    await this.pegoutStatusDataService.deleteByRskBlockHeight(rskBlockHeight);
  }

  /**
   * The same policy as `getFilters`, applied after the decode and by method name
   * rather than by selector. Derived from the one list for that reason: this was
   * a third hand-written copy, and a method dropped from one and not the others
   * stops being processed without anything saying so. `''` is the empty-calldata
   * case — the parser reports no method name for a plain value transfer.
   */
  public isMethodAccepted(extendedBridgeTx: ExtendedBridgeTx) {
    const acceptedMethods: string[] = ['', ...PEGOUT_ROUTE_METHODS];
    const name = (extendedBridgeTx.method.name || extendedBridgeTx.method.name === '') ? extendedBridgeTx.method.name : extendedBridgeTx.method as unknown as string;
    return acceptedMethods.some(am => am == name);
  }

  private async getTxFromRskTransaction(rskTxHash: string): Promise<FullRskTransaction> {
    const web3: Web3 = createRskWeb3(`${process.env.RSK_NODE_HOST}`)
    const web3Tx = await web3.eth.getTransaction(rskTxHash);
    return FullRskTransaction.fromWeb3TransactionWithValue(web3Tx);
  }

}
