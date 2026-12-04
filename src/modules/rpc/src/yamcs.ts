import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';

import yamcsDescriptor from './proto/yamcs.json';
import type { ProtoGrpcType } from './proto/yamcs/processing';
import type { ProtoGrpcType as EventsProtoGrpcType } from './proto/yamcs/events_service';
import type { ProtoGrpcType as CommandsProtoGrpcType } from './proto/yamcs/commands_service';
import type { ProtoGrpcType as InstancesProtoGrpcType } from './proto/yamcs/instances_service';
import type { ProtoGrpcType as BucketsProtoGrpcType } from './proto/yamcs/buckets';
import type { ProtoGrpcType as FileTransferProtoGrpcType } from './proto/yamcs/filetransfer';
import type { Value as ArgumentValue } from './proto/yamcs/google/protobuf/Value';
import type { BucketsApiClient } from './proto/yamcs/yamcs/protobuf/buckets/BucketsApi';
import type { ListBucketsResponse__Output } from './proto/yamcs/yamcs/protobuf/buckets/ListBucketsResponse';
import type { ListObjectsResponse__Output } from './proto/yamcs/yamcs/protobuf/buckets/ListObjectsResponse';
import type { ObjectInfo__Output } from './proto/yamcs/yamcs/protobuf/buckets/ObjectInfo';
import type { HttpBody__Output } from './proto/yamcs/yamcs/api/HttpBody';
import type { CommandHistoryEntry__Output } from './proto/yamcs/yamcs/protobuf/commanding/CommandHistoryEntry';
import type { CommandsApiClient } from './proto/yamcs/yamcs/protobuf/commanding/CommandsApi';
import type { IssueCommandResponse__Output } from './proto/yamcs/yamcs/protobuf/commanding/IssueCommandResponse';
import type { EventsApiClient } from './proto/yamcs/yamcs/protobuf/events/EventsApi';
import type { Event__Output } from './proto/yamcs/yamcs/protobuf/events/Event';
import type { ListEventsResponse__Output } from './proto/yamcs/yamcs/protobuf/events/ListEventsResponse';
import type { FileTransferApiClient } from './proto/yamcs/yamcs/protobuf/filetransfer/FileTransferApi';
import type { FileTransferServiceInfo__Output } from './proto/yamcs/yamcs/protobuf/filetransfer/FileTransferServiceInfo';
import type { ListFileTransferServicesResponse__Output } from './proto/yamcs/yamcs/protobuf/filetransfer/ListFileTransferServicesResponse';
import type { TransferInfo__Output } from './proto/yamcs/yamcs/protobuf/filetransfer/TransferInfo';
import type { InstancesApiClient } from './proto/yamcs/yamcs/protobuf/instances/InstancesApi';
import type { ListInstancesResponse__Output } from './proto/yamcs/yamcs/protobuf/instances/ListInstancesResponse';
import type { YamcsInstance__Output } from './proto/yamcs/yamcs/protobuf/instances/YamcsInstance';
import type { CommandInfo__Output } from './proto/yamcs/yamcs/protobuf/mdb/CommandInfo';
import type { ListCommandsResponse__Output } from './proto/yamcs/yamcs/protobuf/mdb/ListCommandsResponse';
import type { MdbApiClient } from './proto/yamcs/yamcs/protobuf/mdb/MdbApi';
import type { ListParametersRequest } from './proto/yamcs/yamcs/protobuf/mdb/ListParametersRequest';
import type { ListParametersResponse__Output } from './proto/yamcs/yamcs/protobuf/mdb/ListParametersResponse';
import type { ProcessingApiClient } from './proto/yamcs/yamcs/protobuf/processing/ProcessingApi';
import type { SubscribeParametersData__Output } from './proto/yamcs/yamcs/protobuf/processing/SubscribeParametersData';
import type { ParameterValue__Output } from './proto/yamcs/yamcs/protobuf/pvalue/ParameterValue';
import type { ProcessorInfo__Output } from './proto/yamcs/yamcs/protobuf/yamcsManagement/ProcessorInfo';

export type { ParameterValue__Output as YamcsParameterValue } from './proto/yamcs/yamcs/protobuf/pvalue/ParameterValue';
export type { Value__Output as YamcsValue } from './proto/yamcs/yamcs/protobuf/Value';
export type { Timestamp__Output as YamcsTimestamp } from './proto/yamcs/google/protobuf/Timestamp';
export type { Event__Output as YamcsEvent } from './proto/yamcs/yamcs/protobuf/events/Event';

/**
 * The component and event name to show for a YAMCS event
 */
export function componentAndName(e: Event__Output): { component: string; name: string } {
    // fprime-yamcs puts an F Prime event's full name, like CdhCore.cmdDisp.OpCodeDispatched,
    // in its extra fields. We split it into the component and the event name.
    const full = e.extra?.fprime_event_name;
    const dot = full?.lastIndexOf('.') ?? -1;
    if (full && dot > 0) {
        return { component: full.slice(0, dot), name: full.slice(dot + 1) };
    }
    // Other events keep YAMCS's source and type
    return { component: e.source ?? '', name: e.type ?? '' };
}
export type { CommandInfo__Output as YamcsCommandInfo } from './proto/yamcs/yamcs/protobuf/mdb/CommandInfo';
export type { ArgumentTypeInfo__Output as YamcsArgumentTypeInfo } from './proto/yamcs/yamcs/protobuf/mdb/ArgumentTypeInfo';
export type { Value as YamcsArgumentValue } from './proto/yamcs/google/protobuf/Value';
export type { CommandHistoryEntry__Output as YamcsCommandHistoryEntry } from './proto/yamcs/yamcs/protobuf/commanding/CommandHistoryEntry';
export type { YamcsInstance__Output as YamcsInstance } from './proto/yamcs/yamcs/protobuf/instances/YamcsInstance';

// 64-bit integers decode as strings so they stay exact, and enums as their names.
// The generated types in ./proto/yamcs assume the same, so these options must match
// the --longs and --enums flags of the proto-ts-yamcs script in the root package.json.
const yamcsDefinition = protoLoader.fromJSON(yamcsDescriptor as any, {
    longs: String,
    enums: String,
});
const yamcsPackage = grpc.loadPackageDefinition(yamcsDefinition) as unknown as ProtoGrpcType & EventsProtoGrpcType & CommandsProtoGrpcType & InstancesProtoGrpcType
    & BucketsProtoGrpcType & FileTransferProtoGrpcType;

/**
 * Client for the YAMCS API that the yamcs-grpc plugin serves over gRPC.
 */
export class YamcsClient {
    private readonly processing: ProcessingApiClient;
    private readonly mdb: MdbApiClient;
    private readonly events: EventsApiClient;
    private readonly commands: CommandsApiClient;
    private readonly instances: InstancesApiClient;
    private readonly buckets: BucketsApiClient;
    private readonly fileTransfer: FileTransferApiClient;

    constructor(address: string) {
        const credentials = grpc.credentials.createInsecure();
        this.processing = new yamcsPackage.yamcs.protobuf.processing.ProcessingApi(address, credentials, {
            // Ping after 5 quiet minutes so we notice a dead connection, as yamcs-recorder does.
            // The plugin, like any grpc-java server, closes the connection of a client that pings
            // more often than that.
            'grpc.keepalive_time_ms': 5 * 60 * 1000,
            'grpc.max_receive_message_length': 64 * 1024 * 1024,
        });
        // The other APIs share ProcessingApi's channel, so we only need to wait on and close processing.
        this.mdb = new yamcsPackage.yamcs.protobuf.mdb.MdbApi(address, credentials, {
            channelOverride: this.processing.getChannel(),
        });
        this.events = new yamcsPackage.yamcs.protobuf.events.EventsApi(address, credentials, {
            channelOverride: this.processing.getChannel(),
        });
        this.commands = new yamcsPackage.yamcs.protobuf.commanding.CommandsApi(address, credentials, {
            channelOverride: this.processing.getChannel(),
        });
        this.instances = new yamcsPackage.yamcs.protobuf.instances.InstancesApi(address, credentials, {
            channelOverride: this.processing.getChannel(),
        });
        this.buckets = new yamcsPackage.yamcs.protobuf.buckets.BucketsApi(address, credentials, {
            channelOverride: this.processing.getChannel(),
        });
        this.fileTransfer = new yamcsPackage.yamcs.protobuf.filetransfer.FileTransferApi(address, credentials, {
            channelOverride: this.processing.getChannel(),
        });
    }

    waitForReady(timeoutMs: number): Promise<void> {
        return new Promise((resolve, reject) => {
            this.processing.waitForReady(Date.now() + timeoutMs, (err) => err ? reject(err) : resolve());
        });
    }

    /**
     * Every instance on the server, running or not. Each has its name and state,
     * and a failureCause when its state is FAILED.
     */
    async listInstances(): Promise<YamcsInstance__Output[]> {
        const res = await new Promise<ListInstancesResponse__Output>((resolve, reject) => {
            // YAMCS mode waits on this list to connect, so we give ListInstances 10 seconds rather
            // than letting a hung call wait forever.
            this.instances.ListInstances({}, { deadline: Date.now() + 10000 }, (err, res) => err ? reject(err) : resolve(res!));
        });
        return res.instances ?? [];
    }

    /**
     * Qualified names of instance's TELEMETERED parameters, the ones YAMCS
     * decodes from telemetry.
     */
    listTelemetered(instance: string): Promise<string[]> {
        return this.listParameters({ instance, source: 'TELEMETERED' });
    }

    /**
     * Qualified names of the SYSTEM parameters YAMCS publishes about instance's
     * links, like /yamcs/<server id>/links/UDP_TM_IN/dataInRate.
     */
    listLinkParameters(instance: string): Promise<string[]> {
        return this.listParameters({ instance, source: 'SYSTEM', q: '/links/' });
    }

    // YAMCS lists parameters a page at a time, so we keep asking, passing back
    // each page's continuation token, until a page comes without one.
    private async listParameters(request: ListParametersRequest): Promise<string[]> {
        const names: string[] = [];
        let next: string | undefined;
        do {
            const page = await new Promise<ListParametersResponse__Output>((resolve, reject) => {
                this.mdb.ListParameters({ ...request, next }, (err, res) => err ? reject(err) : resolve(res!));
            });
            for (const p of page.parameters ?? []) {
                if (p.qualifiedName) {
                    names.push(p.qualifiedName);
                }
            }
            next = page.continuationToken || undefined;
        } while (next);
        return names;
    }

    /**
     * The commands in instance's mission database, without abstract commands, which
     * can't be issued. We ask for details so a command's baseCommand, the command it
     * builds on, comes back in full, not only as a name.
     */
    async listCommands(instance: string): Promise<CommandInfo__Output[]> {
        const commands: CommandInfo__Output[] = [];
        let next: string | undefined;
        do {
            const page = await new Promise<ListCommandsResponse__Output>((resolve, reject) => {
                this.mdb.ListCommands({ instance, noAbstract: true, details: true, next }, (err, res) => err ? reject(err) : resolve(res!));
            });
            commands.push(...page.commands ?? []);
            next = page.continuationToken || undefined;
        } while (next);
        return commands;
    }

    /**
     * Subscribe to parameters on a processor. YAMCS first sends the cached value
     * of each parameter, then every new value it receives. Names YAMCS does not
     * know are skipped rather than ending the subscription. Every value passed to
     * onValues has its qualified name in id.name. The subscription ends when the
     * processor stops.
     * @returns a function that cancels the subscription
     */
    subscribeParameters(
        instance: string,
        processor: string,
        names: readonly string[],
        onValues: (values: ParameterValue__Output[]) => void,
        onEnd: (err: Error) => void,
    ): () => void {
        const call = this.processing.SubscribeParameters();
        // YAMCS never ends a parameter subscription whose processor stops, for
        // example when someone restarts the instance. It just goes quiet. So we
        // watch the processor and end the subscription ourselves.
        const watch = this.processing.SubscribeProcessors({ instance, processor });
        let ended = false;
        const cancel = () => {
            ended = true;
            call.cancel();
            watch.cancel();
        };
        const end = (err: Error) => {
            if (!ended) {
                cancel();
                onEnd(err);
            }
        };
        watch.on('data', (info: ProcessorInfo__Output) => {
            if (info.state === 'STOPPING' || info.state === 'TERMINATED' || info.state === 'FAILED') {
                end(new Error(`YAMCS processor ${processor} in instance ${instance} is ${info.state}`));
            }
        });
        // For both streams, 'status' arrives once however the call ends. 'error'
        // still needs a listener or Node throws it.
        watch.on('error', () => { });
        watch.on('status', (status: grpc.StatusObject) => {
            if (status.code !== grpc.status.CANCELLED) {
                end(new Error(`YAMCS processor watch ended: ${grpc.status[status.code]} ${status.details}`));
            }
        });

        // Values carry only a numericId. Its name is in the mapping of an
        // earlier (or the same) message on this stream.
        const nameById = new Map<number, string>();
        call.on('data', (data: SubscribeParametersData__Output) => {
            for (const [id, named] of Object.entries(data.mapping ?? {})) {
                if (named.name) {
                    nameById.set(Number(id), named.name);
                }
            }

            const values: ParameterValue__Output[] = [];
            for (const pv of data.values ?? []) {
                const name = nameById.get(pv.numericId ?? -1);
                if (name) {
                    values.push({ ...pv, id: { name } });
                }
            }
            if (values.length > 0) {
                onValues(values);
            }
        });

        call.on('error', () => { });
        call.on('status', (status: grpc.StatusObject) => {
            if (status.code !== grpc.status.CANCELLED) {
                end(new Error(`YAMCS parameter subscription ended: ${grpc.status[status.code]} ${status.details}`));
            }
        });

        call.write({
            instance,
            processor,
            id: names.map((name) => ({ name })),
            sendFromCache: true,
            abortOnInvalid: false,
        });

        return cancel;
    }

    /**
     * The newest events of instance in the YAMCS archive, newest first
     */
    async listEvents(instance: string, limit: number): Promise<Event__Output[]> {
        const page = await new Promise<ListEventsResponse__Output>((resolve, reject) => {
            // Callers may hold live events back until listEvents returns, so we give
            // ListEvents 10 seconds rather than letting a hung call wait forever.
            this.events.ListEvents({ instance, limit, order: 'desc' }, { deadline: Date.now() + 10000 }, (err, res) => err ? reject(err) : resolve(res!));
        });
        // ListEventsResponse also fills its deprecated event field with the same list, so we read only events.
        return page.events ?? [];
    }

    /**
     * Subscribe to the events of instance as YAMCS raises them. YAMCS sends
     * no earlier events; listEvents has those. YAMCS does not end this
     * subscription when the instance restarts. It just goes quiet, so callers
     * need another way to notice, like the processor watch in subscribeParameters.
     * @returns a function that cancels the subscription
     */
    subscribeEvents(
        instance: string,
        onEvent: (event: Event__Output) => void,
        onEnd: (err: Error) => void,
    ): () => void {
        const call = this.events.SubscribeEvents();
        call.on('data', onEvent);

        // 'status' arrives once however the call ends. 'error' still needs a
        // listener or Node throws it.
        call.on('error', () => { });
        call.on('status', (status: grpc.StatusObject) => {
            if (status.code !== grpc.status.CANCELLED) {
                onEnd(new Error(`YAMCS event subscription ended: ${grpc.status[status.code]} ${status.details}`));
            }
        });

        call.write({ instance });

        return () => call.cancel();
    }

    /**
     * Issue a command by name on a processor. YAMCS checks the arguments
     * against its mission database and replies once the command is queued, with
     * the id of its command history entry.
     *
     * Pass an origin that no other client uses and a different sequenceNumber
     * for each command. YAMCS builds the id from the time in milliseconds,
     * origin and sequenceNumber. Two commands with the same id share one
     * history entry.
     */
    async issueCommand(
        instance: string,
        processor: string,
        name: string,
        args: Record<string, ArgumentValue>,
        origin: string,
        sequenceNumber: number,
    ): Promise<string> {
        const res = await new Promise<IssueCommandResponse__Output>((resolve, reject) => {
            this.commands.IssueCommand({ instance, processor, name, args: { fields: args }, origin, sequenceNumber }, (err, res) => err ? reject(err) : resolve(res!));
        });
        return res.id!;
    }

    /**
     * The command history entry with the given id, holding every attribute
     * YAMCS has recorded for that command so far, such as whether it was sent.
     */
    getCommand(instance: string, id: string): Promise<CommandHistoryEntry__Output> {
        return new Promise((resolve, reject) => {
            this.commands.GetCommand({ instance, id }, (err, res) => err ? reject(err) : resolve(res!));
        });
    }

    /**
     * The running file transfer services of instance. The calls below name
     * no service, so YAMCS uses the instance's first one.
     */
    async listFileTransferServices(instance: string): Promise<FileTransferServiceInfo__Output[]> {
        const res = await new Promise<ListFileTransferServicesResponse__Output>((resolve, reject) => {
            this.fileTransfer.ListFileTransferServices({ instance }, (err, res) => err ? reject(err) : resolve(res!));
        });
        return res.services ?? [];
    }

    /**
     * Store data in bucket as objectName, replacing any object with that name
     */
    async putObject(bucket: string, objectName: string, data: Buffer): Promise<void> {
        await new Promise((resolve, reject) => {
            this.buckets.UploadObject({ bucketName: bucket, objectName, data: { data } }, (err, res) => err ? reject(err) : resolve(res));
        });
    }

    /**
     * The names of every bucket on the server
     */
    async listBuckets(): Promise<string[]> {
        const res = await new Promise<ListBucketsResponse__Output>((resolve, reject) => {
            this.buckets.ListBuckets({}, (err, res) => err ? reject(err) : resolve(res!));
        });
        return (res.buckets ?? []).map((b) => b.name!);
    }

    /**
     * Every object in bucket, including those with a '/' in their name
     */
    async listObjects(bucket: string): Promise<ObjectInfo__Output[]> {
        const res = await new Promise<ListObjectsResponse__Output>((resolve, reject) => {
            this.buckets.ListObjects({ bucketName: bucket }, (err, res) => err ? reject(err) : resolve(res!));
        });
        return res.objects ?? [];
    }

    /**
     * The contents of objectName in bucket. YAMCS sends it in one message, so
     * a file over the 64 MiB we accept fails.
     */
    async getObject(bucket: string, objectName: string): Promise<Buffer> {
        const res = await new Promise<HttpBody__Output>((resolve, reject) => {
            this.buckets.GetObject({ bucketName: bucket, objectName }, (err, res) => err ? reject(err) : resolve(res!));
        });
        return res.data ?? Buffer.alloc(0);
    }

    /**
     * Start uplinking the object objectName in bucket to remotePath on the
     * spacecraft. YAMCS replies once it has created the transfer.
     */
    upload(instance: string, bucket: string, objectName: string, remotePath: string): Promise<TransferInfo__Output> {
        return new Promise((resolve, reject) => {
            this.fileTransfer.CreateTransfer({ instance, direction: 'UPLOAD', bucket, objectName, remotePath }, (err, res) => err ? reject(err) : resolve(res!));
        });
    }

    getTransfer(instance: string, id: string): Promise<TransferInfo__Output> {
        return new Promise((resolve, reject) => {
            this.fileTransfer.GetTransfer({ instance, id }, (err, res) => err ? reject(err) : resolve(res!));
        });
    }

    cancelTransfer(instance: string, id: string): Promise<void> {
        return new Promise((resolve, reject) => {
            this.fileTransfer.CancelTransfer({ instance, id }, (err) => err ? reject(err) : resolve());
        });
    }

    close() {
        this.processing.close();
    }
}
