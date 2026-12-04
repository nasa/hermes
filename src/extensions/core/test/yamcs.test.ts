import { afterEach, describe, expect, jest, test } from '@jest/globals';

// Settings a test has set. Every other setting reads as unset and takes its default.
const mockSettings: Record<string, unknown> = {};
// Files a test has written to workspace storage, by path
const mockFiles = new Map<string, Uint8Array>();
// The commands registered so far, by name, so a test can run one
const mockCommands = new Map<string, (...args: unknown[]) => unknown>();
afterEach(() => {
    Object.keys(mockSettings).forEach((key) => delete mockSettings[key]);
    mockFiles.clear();
    jest.restoreAllMocks();
});

// Jest swaps 'vscode' for the stub in src/fallback/vscode, whose EventEmitter never calls
// its listeners. These tests need events to fire, so we mock one that does.
jest.mock('vscode', () => {
    class EventEmitter<T> {
        private listeners = new Set<(e: T) => void>();
        event = (listener: (e: T) => void) => {
            this.listeners.add(listener);
            return { dispose: () => { this.listeners.delete(listener); } };
        };
        fire(e: T) {
            for (const listener of this.listeners) {
                listener(e);
            }
        }
        dispose() {
            this.listeners.clear();
        }
    }
    type Uri = { path: string };
    // What VS Code returns for each listener and provider a language registers
    const none = () => ({ dispose: () => { } });
    return {
        ...jest.requireActual<object>('vscode'),
        EventEmitter,
        FileType: { File: 1 },
        Uri: { joinPath: (dir: Uri, name: string) => ({ path: `${dir.path}/${name}` }) },
        // What VscodeApi needs to switch modes
        StatusBarAlignment: { Left: 1 },
        CancellationTokenSource: class { cancel() { } dispose() { } },
        window: {
            showInputBox: jest.fn(),
            showQuickPick: jest.fn(),
            showWarningMessage: jest.fn(),
            activeNotebookEditor: undefined,
            createStatusBarItem: () => ({ show: () => { }, hide: () => { }, dispose: () => { } }),
            // CommandStatuses calls the next three
            createTextEditorDecorationType: () => ({ dispose: () => { } }),
            onDidChangeVisibleTextEditors: () => ({ dispose: () => { } }),
            visibleTextEditors: [],
        },
        workspace: {
            getConfiguration: () => ({ get: (key: string) => mockSettings[key] }),
            onDidCloseTextDocument: none,
            onDidChangeNotebookDocument: jest.fn(none),
            // CommandStatuses calls the next three
            onDidChangeTextDocument: () => ({ dispose: () => { } }),
            notebookDocuments: [],
            applyEdit: async () => true,
            // Workspace storage, kept in mockFiles. Like VS Code, delete throws for a file that doesn't exist.
            fs: {
                createDirectory: async () => { },
                writeFile: async (file: Uri, content: Uint8Array) => { mockFiles.set(file.path, content); },
                readFile: async (file: Uri) => mockFiles.get(file.path)!,
                readDirectory: async () => [...mockFiles.keys()].map((path) => [path.slice(path.lastIndexOf('/') + 1), 1]),
                delete: async (file: Uri) => {
                    if (!mockFiles.delete(file.path)) {
                        throw new Error(`${file.path} not found`);
                    }
                },
            },
        },
        languages: {
            createDiagnosticCollection: () => ({ set: () => { } }),
            registerHoverProvider: none, registerDocumentHighlightProvider: none, registerCompletionItemProvider: none,
            registerSignatureHelpProvider: none, registerDocumentLinkProvider: none, registerDefinitionProvider: none,
            registerCodeLensProvider: none, registerCodeActionsProvider: none, registerDocumentSemanticTokensProvider: none,
        },
        SemanticTokensBuilder: class { push() { } },
        SemanticTokensLegend: class { },
        // FswNotebookLanguageProvider and CommandStatuses call the entries below
        commands: {
            registerCommand: (name: string, run: (...args: unknown[]) => unknown) => {
                mockCommands.set(name, run);
                return { dispose: () => { } };
            },
        },
        ThemeColor: class { constructor(readonly id: string) { } },
        MarkdownString: class {
            value = '';
            appendCodeblock(code: string) {
                this.value = code;
                return this;
            }
        },
        Range: class {
            readonly start: object;
            readonly end: object;
            constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
                this.start = { line: startLine, character: startCharacter };
                this.end = { line: endLine, character: endCharacter };
            }
        },
        // As in VS Code, a diagnostic is an error unless it says otherwise
        Diagnostic: class { severity = 0; constructor(readonly range: unknown, readonly message: string) { } },
        DiagnosticSeverity: { Error: 0 },
        NotebookCellOutput: class { constructor(readonly items: unknown[]) { } },
        // As in VS Code, an output item holds its text as bytes
        NotebookCellOutputItem: { text: (value: string) => ({ data: Buffer.from(value) }) },
        // A WorkspaceEdit keeps the edits set on it, so notebookCell's applyEdit can apply them
        WorkspaceEdit: class {
            edits: object[] = [];
            set(_uri: unknown, edits: object[]) {
                this.edits = edits;
            }
        },
        NotebookEdit: { updateCellMetadata: (index: number, newCellMetadata: object) => ({ index, newCellMetadata }) },
        NotebookCellStatusBarItem: class { constructor(public text: string, public alignment: number) { } },
        NotebookCellStatusBarAlignment: { Left: 1 },
        QuickPickItemKind: { Separator: -1, Default: 0 },
    };
});

import { EventEmitter as NodeEventEmitter } from 'events';
import { Readable } from 'stream';
import * as vscode from 'vscode';
import Long from 'long';
import type * as Hermes from '@gov.nasa.jpl.hermes/api';
import { YamcsClient, YamcsCommandHistoryEntry, YamcsCommandInfo, YamcsEvent, YamcsParameterValue, YamcsValue } from '@gov.nasa.jpl.hermes/rpc';
import type { CommandValue, Expression } from '@gov.nasa.jpl.hermes/sequence';
import { NextTokenExpression } from '@gov.nasa.jpl.hermes/sequence';
import { Def, Dictionary, Proto } from '@gov.nasa.jpl.hermes/types';
import { DictionaryLanguageItem, FswNotebookLanguageProvider, Language } from '@gov.nasa.jpl.hermes/vscode';

import { VscodeApi } from '../src/api';
import { Offline } from '../src/api/Offline';
import { inTopLevelSpaceSystem, YamcsBackendProvider, YamcsEventSource, YamcsParameterSource } from '../src/api/Yamcs';
import { TelemetryDatabase } from '../src/components/TelemetryViewer';
import { yamcsEventRows } from '../src/components/yamcsEvents';
import { NotebookController } from '../src/notebook/NotebookController';
import { leaves, splitName } from '../src/components/yamcsRows';
import { argumentValue, commandComplete, commandSent, commandState, Verifier, yamcsArguments, yamcsDictionary } from '../src/api/yamcsCommands';
import { YamcsLanguage } from '../src/kernels/yamcs';
import { buildLinks, healthy, LinkHealth } from '../src/api/yamcsLinks';

// Values as the live fprime-project instance sent them
const packetSequence: YamcsValue = {
    type: 'AGGREGATE',
    aggregateValue: {
        name: ['GroupFlags', 'Count'],
        value: [
            { type: 'ENUMERATED', stringValue: 'Standalone', sint64Value: '3' },
            { type: 'UINT32', uint32Value: 14310 },
        ],
    },
};
const packetId: YamcsValue = {
    type: 'AGGREGATE',
    aggregateValue: {
        name: ['Version', 'Type', 'SecHdrFlag', 'APID'],
        value: [
            { type: 'UINT32', uint32Value: 0 },
            { type: 'BOOLEAN', booleanValue: false },
            { type: 'BOOLEAN', booleanValue: false },
            { type: 'UINT32', uint32Value: 4 },
        ],
    },
};
const comQueueDepth: YamcsValue = {
    type: 'ARRAY',
    arrayValue: [{ type: 'UINT32', uint32Value: 0 }, { type: 'UINT32', uint32Value: 2 }],
};
const fprimeTime = (seconds: number): YamcsValue => ({
    type: 'AGGREGATE',
    aggregateValue: {
        name: ['timeBase', 'timeContext', 'seconds', 'useconds'],
        value: [
            { type: 'ENUMERATED', stringValue: 'TB_WORKSTATION_TIME', sint64Value: '2' },
            { type: 'UINT32', uint32Value: 0 },
            { type: 'UINT32', uint32Value: seconds },
            { type: 'UINT32', uint32Value: 145838 },
        ],
    },
});

function pv(name: string, ms: number, engValue: YamcsValue): YamcsParameterValue {
    return {
        id: { name },
        engValue,
        acquisitionTime: { seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 },
    };
}

function tokenSource() {
    const cancelled = new vscode.EventEmitter<void>();
    const token: vscode.CancellationToken = { isCancellationRequested: false, onCancellationRequested: cancelled.event };
    // As VS Code's CancellationTokenSource does, cancel marks the token cancelled and then calls every listener
    const cancel = () => {
        token.isCancellationRequested = true;
        cancelled.fire();
    };
    return { token, cancel };
}

// A notebook cell with a command on each of its lines, in an editor that is visible. The cell is the only one in its
// notebook. decorations gives what the editor draws for each command, statuses gives only the text, and outputs gives
// the text of each of the cell's outputs.
function notebookCell(...lines: string[]) {
    const document: Partial<vscode.TextDocument> = {
        version: 1,
        languageId: 'yamcs',
        lineCount: lines.length,
        lineAt: (line: number | vscode.Position) => ({ text: lines[Number(line)], range: new vscode.Range(Number(line), 0, Number(line), lines[Number(line)].length) } as vscode.TextLine),
    };
    const setDecorations = jest.fn<vscode.TextEditor['setDecorations']>();
    const editor: Partial<vscode.TextEditor> = { document: document as vscode.TextDocument, setDecorations };
    jest.replaceProperty(vscode.window, 'visibleTextEditors', [editor as vscode.TextEditor]);

    const outputs: vscode.NotebookCellOutput[] = [];
    const execution: Partial<vscode.NotebookCellExecution> = {
        appendOutput: async (output) => {
            outputs.push(...[output].flat());
        },
        // As in VS Code, this swaps the items of an output the cell already has
        replaceOutputItems: async (items, output) => {
            output.items = [items].flat();
        },
    };
    const notebook: Partial<vscode.NotebookDocument> = { getCells: () => [cell as vscode.NotebookCell] };
    const cell: Partial<vscode.NotebookCell> & { metadata: object } = { index: 0, notebook: notebook as vscode.NotebookDocument, metadata: {}, document: document as vscode.TextDocument };
    jest.replaceProperty(vscode.workspace, 'notebookDocuments', [notebook as vscode.NotebookDocument]);
    // As VS Code does, applying an edit to the cell's metadata replaces the metadata
    jest.spyOn(vscode.workspace, 'applyEdit').mockImplementation(async (edit) => {
        cell.metadata = (edit as vscode.WorkspaceEdit & { edits: vscode.NotebookEdit[] }).edits[0].newCellMetadata!;
        return true;
    });
    const decorations = () => setDecorations.mock.lastCall![1] as vscode.DecorationOptions[];
    return {
        cell: cell as vscode.NotebookCell & { metadata: object },
        execution: execution as vscode.NotebookCellExecution,
        setDecorations,
        decorations,
        statuses: () => decorations().map((decoration) => decoration.renderOptions?.after?.contentText),
        outputs: () => outputs.map((output) => Buffer.from(output.items[0].data).toString()),
    };
}

// A cell language whose cells hold the given commands, one on each line
class Cells extends FswNotebookLanguageProvider {
    constructor(api: Hermes.Api, private readonly commands: CommandValue[], language = 'yamcs') {
        super(language, () => true, api);
    }

    async *parse(): AsyncIterable<[CommandValue, vscode.Range]> {
        for (const [line, value] of this.commands.entries()) {
            yield [value, new vscode.Range(line, 0, line, 3)];
        }
    }
}

describe('splitName', () => {
    test('splits at the last slash', () => {
        expect(splitName('/Ref_Ref/Ref/systemResources/CPU'))
            .toEqual(['/Ref_Ref/Ref/systemResources', 'CPU']);
    });

    test('puts a root parameter in /', () => {
        expect(splitName('/P')).toEqual(['/', 'P']);
    });
});

describe('inTopLevelSpaceSystem', () => {
    test('matches packet header fields but not channels', () => {
        expect(inTopLevelSpaceSystem('/Dep/FPrimeTime')).toBe(true);
        expect(inTopLevelSpaceSystem('/Dep/CdhCore/version/FrameworkVersion')).toBe(false);
        expect(inTopLevelSpaceSystem('/Dep/systemResources/CPU')).toBe(false);
    });

    test('does not match a parameter in the root space system', () => {
        expect(inTopLevelSpaceSystem('/P')).toBe(false);
    });
});

describe('YamcsBackendProvider', () => {
    test('stops connecting as soon as it is cancelled', async () => {
        const { token, cancel } = tokenSource();

        // Nothing listens on port 1, so without the cancel this would wait out the 5 s connect deadline
        const started = Date.now();
        const connecting = new YamcsBackendProvider().provideBackendApi(
            { address: '127.0.0.1:1', processor: 'realtime' },
            {} as vscode.ExtensionContext,
            { debug: () => { }, info: () => { }, warn: () => { }, error: () => { } },
            token,
        );
        setTimeout(cancel, 100);
        await expect(connecting).rejects.toThrow('Could not connect to YAMCS at 127.0.0.1:1: Error: Cancelled');
        expect(Date.now() - started).toBeLessThan(2000);
    });

    test('prefills the prompt from the setting, then from the last answer', async () => {
        const showInputBox = jest.mocked(vscode.window.showInputBox);
        const prefilled = () => showInputBox.mock.calls.map(([options]) => options?.value);
        const provider = new YamcsBackendProvider();
        mockSettings['hermes.host.yamcs'] = { address: 'set-server:8091', processor: 'replay', includeTopLevel: true };

        // The prompt asks only for the address, so processor and includeTopLevel come from the setting
        showInputBox.mockResolvedValueOnce('yamcs-server:8095');
        expect(await provider.promptForState()).toEqual({ address: 'yamcs-server:8095', processor: 'replay', includeTopLevel: true });
        expect(prefilled()).toEqual(['set-server:8091']);

        // Escape cancels
        showInputBox.mockClear();
        showInputBox.mockResolvedValueOnce(undefined);
        expect(await provider.promptForState()).toBeNull();
        expect(prefilled()).toEqual(['yamcs-server:8095']);
    });
});

describe('leaves', () => {
    test('names aggregate members and array elements like the recorder', () => {
        expect(leaves(packetSequence)).toEqual([
            { memberPath: '.GroupFlags', valueStr: 'Standalone', valueNum: 3 },
            { memberPath: '.Count', valueStr: '14310', valueNum: 14310 },
        ]);
        expect(leaves(packetId).map((l) => [l.memberPath, l.valueStr, l.valueNum])).toEqual([
            ['.Version', '0', 0],
            ['.Type', 'false', 0],
            ['.SecHdrFlag', 'false', 0],
            ['.APID', '4', 4],
        ]);
        expect(leaves(comQueueDepth).map((l) => l.memberPath)).toEqual(['[0]', '[1]']);
    });

    test('nests paths', () => {
        const value: YamcsValue = {
            type: 'ARRAY',
            arrayValue: [
                { type: 'AGGREGATE', aggregateValue: { name: ['x', 'y'], value: [{ type: 'DOUBLE', doubleValue: 1.5 }, { type: 'ARRAY', arrayValue: [{ type: 'SINT32', sint32Value: -1 }] }] } },
            ],
        };
        expect(leaves(value).map((l) => [l.memberPath, l.valueStr])).toEqual([['[0].x', '1.5'], ['[0].y[0]', '-1']]);
    });

    test('formats scalars', () => {
        const one = (v: YamcsValue) => leaves(v)[0];
        expect(one({ type: 'FLOAT', floatValue: Math.fround(0.1) })).toEqual({ memberPath: '', valueStr: '0.1', valueNum: 0.1 });
        expect(one({ type: 'UINT64', uint64Value: '18446744073709551615' }).valueStr).toBe('18446744073709551615');
        expect(one({ type: 'SINT64', sint64Value: '-9007199254740993' }).valueStr).toBe('-9007199254740993');
        expect(one({ type: 'BOOLEAN', booleanValue: true }).valueNum).toBe(1);
        expect(one({ type: 'STRING', stringValue: '7d8f579' })).toEqual({ memberPath: '', valueStr: '7d8f579', valueNum: NaN });
        expect(one({ type: 'TIMESTAMP', stringValue: '2026-10-01T00:00:00.000Z', timestampValue: '1' }).valueStr).toBe('2026-10-01T00:00:00.000Z');
        expect(one({ type: 'BINARY', binaryValue: Buffer.from([0xca, 0xfe]) }).valueStr).toBe('cafe');
    });

    test('leaves out scalars without a value', () => {
        expect(leaves({ type: 'NONE' })).toEqual([]);
        expect(leaves({ type: 'UINT32' })).toEqual([]);
        expect(leaves({ type: 'BINARY' })).toEqual([]);
        expect(leaves(undefined)).toEqual([]);
    });
});

describe('TelemetryDatabase with YAMCS parameters', () => {
    function database() {
        const parameters = new vscode.EventEmitter<YamcsParameterValue[]>();
        const api: Partial<Hermes.Api & YamcsParameterSource> = {
            onTelemetry: () => ({ dispose: () => { } }),
            onYamcsParameters: (handler) => parameters.event((values) => handler('fprime-project', values)),
        };
        const db = new TelemetryDatabase(api as Hermes.Api);
        return { db, send: (values: YamcsParameterValue[]) => parameters.fire(values) };
    }

    test('stores one channel per leaf at its acquisition time', () => {
        const { db, send } = database();
        send([
            pv('/Ref_Ref/CCSDS_Packet_Sequence', 1000, packetSequence),
            pv('/Ref_Ref/CdhCore/version/FrameworkVersion', 500, { type: 'STRING', stringValue: '7d8f579' }),
        ]);

        const key = 'fprime-project:/Ref_Ref/CCSDS_Packet_Sequence.GroupFlags';
        expect(db.series.get(key)).toEqual({ source: 'fprime-project', component: '/Ref_Ref', name: 'CCSDS_Packet_Sequence.GroupFlags' });
        expect(db.get(key)).toEqual({ time: [1000], sclk: [NaN], valueStr: ['Standalone'], valueNum: [3] });
        expect(db.get('fprime-project:/Ref_Ref/CdhCore/version/FrameworkVersion')?.time).toEqual([500]);
        db.dispose();
    });

    test('drops a value older than the newest point', async () => {
        const { db, send } = database();
        const changed: Set<string>[] = [];
        const sub = db.onNewYamcsData((keys) => changed.push(keys));
        const name = '/Ref_Ref/CCSDS_Packet_ID';
        // The database reports changed keys in 100 ms batches. We wait past that after each send, so if the
        // older point were reported, it would arrive as a second entry rather than merge into the first
        send([pv(name, 1000, packetId), pv(name, 3000, packetId)]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        send([pv(name, 2999, packetId)]);
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(db.get(`fprime-project:${name}.APID`)!.time).toEqual([1000, 3000]);
        expect(changed).toHaveLength(1);
        sub.dispose();
        db.dispose();
    });

    test('stores a resent cached value once', () => {
        const { db, send } = database();
        const name = '/Ref_Ref/ComCcsds/comQueue/comQueueDepth';
        send([pv(name, 1000, comQueueDepth)]);
        send([pv(name, 1000, comQueueDepth)]);
        expect(db.get(`fprime-project:${name}[1]`)?.time).toEqual([1000]);
        db.dispose();
    });

    test('skips values without a name or acquisition time', () => {
        const { db, send } = database();
        send([{ engValue: comQueueDepth }, { id: { name: '/A/B' }, engValue: comQueueDepth }]);
        expect(db.series.size).toBe(0);
        db.dispose();
    });

    test('reports changed keys once per batch', async () => {
        const { db, send } = database();
        const changed: Set<string>[] = [];
        const sub = db.onNewYamcsData((keys) => changed.push(keys));
        const name = '/Ref_Ref/ComCcsds/comQueue/comQueueDepth';
        send([pv(name, 1000, comQueueDepth), pv(name, 2000, comQueueDepth)]);
        await new Promise((resolve) => setTimeout(resolve, 200));

        expect(changed).toEqual([new Set([`fprime-project:${name}[0]`, `fprime-project:${name}[1]`])]);
        sub.dispose();
        db.dispose();
    });
});

// Events as the live fprime-project instance sent them
const opCodeDispatched: YamcsEvent = {
    source: 'FPrimeEventProcessor',
    generationTime: { seconds: '1790873434', nanos: 505000000 },
    receptionTime: { seconds: '1790873434', nanos: 703000000 },
    seqNumber: 4,
    type: 'CdhCore.cmdDisp.OpCodeDispatched',
    message: '[OpCodeDispatched] Opcode 0x10005001 dispatched to port 0',
    severity: 'INFO',
    createdBy: 'guest',
    extra: {
        Opcode: '268455937', port: '0', fprime_severity: 'COMMAND', fprime_event_id: '16777217', fprime_event_name: 'CdhCore.cmdDisp.OpCodeDispatched',
        fprime_sclk: '1790873434.505713', fprime_time_base: 'TB_WORKSTATION_TIME', fprime_time_context: '0',
    },
};
const seqCountJump: YamcsEvent = {
    source: 'FprimePacketPreprocessor',
    generationTime: { seconds: '1790722468', nanos: 95000000 },
    receptionTime: { seconds: '1790722468', nanos: 95000000 },
    seqNumber: 1,
    type: 'SEQ_COUNT_JUMP',
    message: 'Sequence count jump for APID: 4 old seq: 0 newseq: 0',
    severity: 'WARNING',
};

describe('yamcsEventRows', () => {
    test('keeps the YAMCS fields', () => {
        expect(yamcsEventRows('fprime-project', [opCodeDispatched, seqCountJump], new Set())).toEqual([
            {
                time: 1790873434505,
                sclk: 1790873434.505713,
                source: 'fprime-project',
                component: 'CdhCore.cmdDisp',
                name: 'OpCodeDispatched',
                severity: 'COMMAND',
                message: '[OpCodeDispatched] Opcode 0x10005001 dispatched to port 0',
            },
            {
                time: 1790722468095,
                sclk: NaN,
                source: 'fprime-project',
                component: 'FprimePacketPreprocessor',
                name: 'SEQ_COUNT_JUMP',
                severity: 'WARNING',
                message: 'Sequence count jump for APID: 4 old seq: 0 newseq: 0',
            },
        ]);
    });

    test('shows WARNING_NEW as WARNING, ERROR as SEVERE and no severity as INFO', () => {
        const rows = yamcsEventRows('fprime-project', [
            { ...seqCountJump, seqNumber: 2, severity: 'WARNING_NEW' },
            { ...seqCountJump, seqNumber: 3, severity: undefined },
            { ...seqCountJump, seqNumber: 4, severity: 'SEVERE' },
            { ...seqCountJump, seqNumber: 5, severity: 'ERROR' },
        ], new Set());
        expect(rows.map((r) => r.severity)).toEqual(['WARNING', 'INFO', 'SEVERE', 'SEVERE']);
    });

    test('drops an event seen before, by instance, generation time, source and sequence number', () => {
        const seen = new Set<string>();
        const t = opCodeDispatched.generationTime!;
        expect(yamcsEventRows('fprime-project', [opCodeDispatched], seen)).toHaveLength(1);
        expect(yamcsEventRows('fprime-project', [{ ...opCodeDispatched, receptionTime: undefined }], seen)).toEqual([]);
        expect(yamcsEventRows('fprime-project', [
            { ...opCodeDispatched, generationTime: { ...t, nanos: t.nanos! + 1 } },
            { ...opCodeDispatched, source: 'FprimePacketPreprocessor' },
            { ...opCodeDispatched, seqNumber: 5 },
        ], seen)).toHaveLength(3);
        expect(yamcsEventRows('other-instance', [opCodeDispatched], seen)).toHaveLength(1);
    });

    test('skips events without a generation time', () => {
        expect(yamcsEventRows('fprime-project', [{ ...opCodeDispatched, generationTime: undefined }], new Set())).toEqual([]);
    });
});

describe('YAMCS event source', () => {
    // A YAMCS backend connected to the running instances in names, whose event subscriptions and listings the test drives
    async function backend(names = ['fprime-project'], includeTopLevel = false) {
        const warn = jest.fn();
        jest.spyOn(YamcsClient.prototype, 'waitForReady').mockResolvedValue(undefined);
        jest.spyOn(YamcsClient.prototype, 'listInstances')
            .mockResolvedValue(names.map((name) => ({ name, state: 'RUNNING', processors: [{ name: 'realtime' }] })));
        jest.spyOn(YamcsClient.prototype, 'listTelemetered').mockImplementation(async (instance) => [`/${instance}/Demo/x`, `/${instance}/FPrimeTime`]);
        jest.spyOn(YamcsClient.prototype, 'listCommands').mockResolvedValue([]);
        jest.spyOn(YamcsClient.prototype, 'listLinkParameters').mockResolvedValue([]);
        jest.spyOn(YamcsClient.prototype, 'listFileTransferServices').mockResolvedValue([]);
        const live = new vscode.EventEmitter<YamcsEvent>();
        const subscribe = jest.spyOn(YamcsClient.prototype, 'subscribeEvents').mockImplementation((_, onEvent) => {
            const subscription = live.event(onEvent);
            return () => subscription.dispose();
        });
        // Each time the backend lists the archive, the listing waits here until the test resolves or rejects it
        const listings: { resolve: (events: YamcsEvent[]) => void; reject: (err: Error) => void }[] = [];
        const list = jest.spyOn(YamcsClient.prototype, 'listEvents').mockImplementation(() => new Promise((resolve, reject) => {
            listings.push({ resolve, reject });
        }));
        const api = await new YamcsBackendProvider().provideBackendApi(
            { address: 'localhost:1', processor: 'realtime', includeTopLevel },
            {} as vscode.ExtensionContext,
            { debug: () => { }, info: () => { }, warn, error: () => { } },
        ) as Hermes.Api & YamcsEventSource & YamcsParameterSource;
        return { api, raise: (event: YamcsEvent) => live.fire(event), listings, subscribe, list, warn };
    }

    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const [first, second, third, fourth] = [4, 5, 6, 7].map((seqNumber) => ({ ...opCodeDispatched, seqNumber }));

    test('sends the newest archived events oldest first, then live events', async () => {
        const { api, raise, listings, subscribe, list } = await backend();
        const batches: YamcsEvent[][] = [];
        const sub = api.onYamcsEvents((_, events) => batches.push(events));
        const [archive] = listings;
        expect(subscribe.mock.invocationCallOrder[0]).toBeLessThan(list.mock.invocationCallOrder[0]);
        expect(list).toHaveBeenCalledWith('fprime-project', 100);

        // third is raised live while the archive is being listed, so the listing has it too.
        raise(third);
        expect(batches).toEqual([]);
        archive.resolve([third, second, first]);
        await settle();
        expect(batches).toEqual([[first, second, third, third]]);

        raise(fourth);
        expect(batches[1]).toEqual([fourth]);
        sub.dispose();
        api.dispose();
    });

    test('sends live events when the archive cannot be listed', async () => {
        const { api, raise, listings, warn } = await backend();
        const batches: YamcsEvent[][] = [];
        const sub = api.onYamcsEvents((_, events) => batches.push(events));
        const [archive] = listings;
        raise(first);
        archive.reject(new Error('UNAVAILABLE'));
        await settle();
        expect(batches).toEqual([[first]]);
        expect(warn).toHaveBeenCalledTimes(1);
        sub.dispose();
        api.dispose();
    });

    test('subscribes to each instance\'s parameters and events, and tells handlers the instance', async () => {
        const { api, listings, subscribe, list } = await backend(['bigdata-a', 'ref']);
        // Each parameter subscription sends a value for every name it was given as soon as it opens
        const subscribeParameters = jest.spyOn(YamcsClient.prototype, 'subscribeParameters')
            .mockImplementation((_instance, _processor, names, onValues) => {
                onValues(names.map((name) => pv(name, 1000, comQueueDepth)));
                return () => { };
            });
        const received: string[] = [];
        const parameters = api.onYamcsParameters((instance, values) => received.push(`${instance} ${values[0].id!.name}`));
        const events = api.onYamcsEvents((instance, batch) => received.push(`${instance} ${batch[0].seqNumber}`));
        // ref's archive listing finishes first, so a batch can't get its instance from the order it arrives in
        listings[1].resolve([second]);
        listings[0].resolve([first]);
        await settle();

        expect(subscribeParameters.mock.calls.map(([instance]) => instance)).toEqual(['bigdata-a', 'ref']);
        expect(subscribe.mock.calls.map(([instance]) => instance)).toEqual(['bigdata-a', 'ref']);
        expect(list.mock.calls.map(([instance]) => instance)).toEqual(['bigdata-a', 'ref']);
        expect(received).toEqual(['bigdata-a /bigdata-a/Demo/x', 'ref /ref/Demo/x', 'ref 5', 'bigdata-a 4']);
        parameters.dispose();
        events.dispose();
        api.dispose();
    });

    test('gives each channel the SCLK of FPrimeTime after the cached values, and shows FPrimeTime only with includeTopLevel', async () => {
        // The subscription first sends the cached values, then one packet, each with a value for every name it was given
        jest.spyOn(YamcsClient.prototype, 'subscribeParameters').mockImplementation((_instance, _processor, names, onValues) => {
            for (const ms of [1000, 2000]) {
                onValues(names.map((name) => pv(name, ms, name.endsWith('/FPrimeTime') ? fprimeTime(ms) : comQueueDepth)));
            }
            return () => { };
        });
        for (const includeTopLevel of [false, true]) {
            const { api } = await backend(['ref'], includeTopLevel);
            const db = new TelemetryDatabase(api);
            expect(db.get('ref:/ref/Demo/x[1]')!.sclk).toEqual([NaN, 2000.145838]);
            expect(db.series.has('ref:/ref/FPrimeTime.seconds')).toBe(includeTopLevel);
            db.dispose();
            api.dispose();
        }
    });

    test('refuses to connect when no instance is running', async () => {
        await expect(backend([])).rejects.toThrow('No YAMCS instance is running');
    });

    test('a cell on Automatic targets the only running instance', async () => {
        const { api } = await backend();
        const cells = new Cells(api, []);
        const [item] = await cells.provideCellStatusBarItems(notebookCell().cell, tokenSource().token);
        expect(item.text).toBe('$(vm) fprime-project');
        cells.dispose();
        api.dispose();
    });

    test('drops a listing that finishes after its listener left', async () => {
        const { api, listings } = await backend();
        const batches: YamcsEvent[][] = [];
        api.onYamcsEvents(() => { }).dispose();
        const sub = api.onYamcsEvents((_, events) => batches.push(events));
        const [abandoned, current] = listings;
        abandoned.resolve([first]);
        current.resolve([second]);
        await settle();
        expect(batches).toEqual([[second]]);
        sub.dispose();
        api.dispose();
    });

    test('a cell lists the events YAMCS raises while the cell runs, except ones whose F Prime severity the notebook settings turn off', async () => {
        // Each event raised here reaches the subscriptions of both instances, and a cell lists only its own instance's
        const { api, raise, listings } = await backend(['fprime-project', 'other-instance']);
        // The test fires onFswChange itself, as Hermes does when YAMCS mode's connection is gone
        const connections = new vscode.EventEmitter<Hermes.Fsw[]>();
        jest.spyOn(api, 'onFswChange').mockImplementation(connections.event);
        const cells = new Cells(api, []);
        // While the cell runs, Hermes reports that the cell's connection is still there, and YAMCS raises three events
        const sequence = jest.spyOn(cells, 'executeSequence').mockImplementation(async (_cell, fsw) => {
            connections.fire([fsw]);
            raise(seqCountJump);
            raise(opCodeDispatched);
            // YAMCS raises this one half a second after the command ends
            setTimeout(() => raise(seqCountJump), 500);
            return true;
        });
        // As the events panel does, a handler subscribes before any cell runs. The backend lists YAMCS's archive
        // when the backend's first handler subscribes, and holds live events back until it has sent the archived
        // ones, so we answer with an empty archive.
        api.onYamcsEvents(() => { });
        listings.forEach((archive) => archive.resolve([]));
        await settle();

        const { cell, execution, outputs } = notebookCell();
        cell.metadata = { hermes: { fsw: 'fprime-project' } };
        mockSettings['hermes.notebook.evrCommand'] = false;
        await cells.execute(cell, execution, tokenSource().token);
        // The cell has ended, so it doesn't list this one
        raise(seqCountJump);

        // evrCommand is off, which hides events of severity COMMAND. opCodeDispatched's F Prime severity
        // is COMMAND and its YAMCS severity is INFO, which no setting hides.
        const [events] = outputs();
        const seqCountJumpRow = {
            time: 1790722468095,
            // The row has NaN here, which JSON writes as null
            sclk: null,
            source: 'fprime-project',
            component: 'FprimePacketPreprocessor',
            name: 'SEQ_COUNT_JUMP',
            severity: 'WARNING',
            message: 'Sequence count jump for APID: 4 old seq: 0 newseq: 0',
        };
        expect(events.split('\n').map((row) => JSON.parse(row))).toEqual([seqCountJumpRow, seqCountJumpRow]);

        // With evrCommand on, a cell also lists opCodeDispatched, with its SCLK, under its F Prime component and event name
        mockSettings['hermes.notebook.evrCommand'] = true;
        const evrCommandOn = notebookCell();
        evrCommandOn.cell.metadata = { hermes: { fsw: 'fprime-project' } };
        await cells.execute(evrCommandOn.cell, evrCommandOn.execution, tokenSource().token);
        const rows = evrCommandOn.outputs()[0].split('\n').map((row) => JSON.parse(row));
        expect(rows).toMatchObject([seqCountJumpRow, { sclk: 1790873434.505713, component: 'CdhCore.cmdDisp', name: 'OpCodeDispatched' }, seqCountJumpRow]);

        // A cell whose connection is gone, as it is while YAMCS mode reconnects, lists no event raised after that
        sequence.mockImplementation(async () => {
            connections.fire([]);
            raise(seqCountJump);
            return true;
        });
        const disconnected = notebookCell();
        disconnected.cell.metadata = { hermes: { fsw: 'fprime-project' } };
        await cells.execute(disconnected.cell, disconnected.execution, tokenSource().token);
        expect(disconnected.outputs()).toEqual(['']);
        api.dispose();
    });
});

describe('YAMCS link health', () => {
    // A link with its status and the bytes per second it received and sent
    const link = (name: string, status: string, inRate = 0, outRate = 0) => ({ name, status, inRate, outRate });
    // Shows the health of these instances. statusBar gives the health item's text, then the colors of the arrows for
    // data coming in and going out.
    function linkHealth(...instances: string[]) {
        const createStatusBarItem = jest.spyOn(vscode.window, 'createStatusBarItem');
        const health = new LinkHealth({ address: 'localhost:1', processor: 'realtime' }, instances);
        const [summary, receiving, sending] = createStatusBarItem.mock.results.map(({ value }) => value as vscode.StatusBarItem);
        const statusBar = () => [summary.text, ...[receiving, sending].map((arrow) => (arrow.color as vscode.ThemeColor).id)];
        return { health, statusBar };
    }

    test('builds each link from its parameters, leaving out the sub-link of each virtual channel', () => {
        expect(buildLinks([
            pv('/yamcs/server/links/UDP_TC_OUT/linkStatus', 0, { type: 'ENUMERATED', stringValue: 'OK' }),
            pv('/yamcs/server/links/UDP_TC_OUT/dataOutRate', 0, { type: 'DOUBLE', doubleValue: 12 }),
            pv('/yamcs/server/links/UDP_TC_OUT.vc1/dataOutRate', 0, { type: 'DOUBLE', doubleValue: 12 }),
        ])).toEqual([link('UDP_TC_OUT', 'OK', 0, 12)]);
    });

    test('counts an instance as healthy while every link is OK and it received data in the last 10 s', () => {
        const ok = [link('UDP_TM_IN', 'OK')];
        expect(healthy({ links: ok, received: [1300, ...Array(9).fill(0)], sent: [] })).toBe(true);
        expect(healthy({ links: ok, received: [1300, ...Array(10).fill(0)], sent: [] })).toBe(false);
        // The split link has to be OK too
        expect(healthy({ links: [...ok, link('UDP_TM_SPLIT_IN', 'DISABLED')], received: [1300], sent: [] })).toBe(false);
    });

    test('counts an instance that hasn\'t sent its links yet as not healthy', () => {
        const { health, statusBar } = linkHealth('bigdata-a', 'ref');
        health.update('bigdata-a', [link('UDP_TM_IN', 'OK', 1300)]);
        expect(statusBar()[0]).toBe('$(info) 1 of 2 healthy');
    });

    test('lights each arrow while the newest rate in its direction is above zero', () => {
        const { health, statusBar } = linkHealth('ref');
        health.update('ref', [link('UDP_TM_IN', 'OK', 1300), link('UDP_TC_OUT', 'OK')]);
        expect(statusBar()).toEqual(['$(pass) 1 healthy', 'charts.green', 'disabledForeground']);
        // We leave out the split link's traffic, since it re-sends telemetry that UDP_TM_IN already received
        health.update('ref', [link('UDP_TM_IN', 'OK'), link('UDP_TM_SPLIT_IN', 'OK', 600), link('UDP_TC_OUT', 'OK', 0, 12)]);
        expect(statusBar()).toEqual(['$(pass) 1 healthy', 'disabledForeground', 'charts.yellow']);
    });

    test('names a link that isn\'t OK, even the split link', () => {
        const { health, statusBar } = linkHealth('ref');
        health.update('ref', [link('UDP_TM_IN', 'OK'), link('UDP_TM_SPLIT_IN', 'DISABLED')]);
        expect(statusBar()[0]).toBe('$(warning) ref: UDP_TM_SPLIT_IN DISABLED');
    });
});

describe('YamcsClient.subscribeParameters', () => {
    // Subscribes a real YamcsClient whose two gRPC streams are fakes the test controls
    function subscribe() {
        // Like grpc-js streams, the fakes are EventEmitters, with mock cancel and write methods for the client to call
        const stream = () => Object.assign(new NodeEventEmitter(), { cancel: jest.fn(), write: jest.fn() });
        const call = stream();
        const watch = stream();
        const client = new YamcsClient('localhost:1');
        // The client's gRPC stub is private and readonly, so we swap it for the fakes with Object.assign
        Object.assign(client, { processing: { SubscribeParameters: () => call, SubscribeProcessors: () => watch } });
        const batches: string[][] = [];
        const onValues = (values: YamcsParameterValue[]) => batches.push(values.map((v) => v.id!.name!));
        const onEnd = jest.fn();
        client.subscribeParameters('fprime-project', 'realtime', ['/A/x'], onValues, onEnd);
        return { call, watch, batches, onEnd };
    }

    test('names values by the mapping YAMCS sent in an earlier message', () => {
        const { call, batches } = subscribe();
        // Values carry only a numeric id. YAMCS sends the names once, in its first message.
        // Id 2 is not in the mapping, so we expect it dropped. toEqual would ignore an undefined
        // name left in its place, so we use toStrictEqual.
        call.emit('data', { mapping: { 1: { name: '/A/x' } }, values: [{ numericId: 1 }, { numericId: 2 }] });
        call.emit('data', { values: [{ numericId: 1 }] });
        expect(batches).toStrictEqual([['/A/x'], ['/A/x']]);
    });

    test.each(['STOPPING', 'TERMINATED', 'FAILED'])('ends when the processor is %s, cancelling both streams', (state) => {
        const { call, watch, onEnd } = subscribe();
        // YAMCS leaves a parameter subscription open but silent when its processor stops, so the watch has to end it
        watch.emit('data', { state: 'RUNNING' });
        expect(onEnd).not.toHaveBeenCalled();
        watch.emit('data', { state });
        expect(onEnd.mock.calls).toEqual([[new Error(`YAMCS processor realtime in instance fprime-project is ${state}`)]]);
        expect(call.cancel).toHaveBeenCalled();
        expect(watch.cancel).toHaveBeenCalled();
    });
});

// Commands as the live fprime-project instance describes them, trimmed to the fields Hermes reads.
// Every F Prime command builds on FPrimeCommand, which builds on CCSDSPacket.
const unsigned = (sizeInBits: number) => ({ engType: 'integer', signed: false, dataEncoding: { sizeInBits } });
const ccsdsPacket: YamcsCommandInfo = {
    name: 'CCSDSPacket',
    qualifiedName: '/BigData_YamcsDeployment/CCSDSPacket',
    argument: [{ name: 'CCSDS_APID', type: unsigned(11) }],
};
const fprimeCommand: YamcsCommandInfo = {
    name: 'FPrimeCommand',
    qualifiedName: '/BigData_YamcsDeployment/FPrimeCommand',
    baseCommand: ccsdsPacket,
    argument: [{ name: 'OpCode', type: unsigned(32) }],
    argumentAssignment: [{ name: 'CCSDS_APID', value: '0' }],
};
const noOpString: YamcsCommandInfo = {
    name: 'CMD_NO_OP_STRING',
    qualifiedName: '/BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING',
    baseCommand: fprimeCommand,
    argument: [{ name: 'arg1', type: { engType: 'string', name: 'string40' } }],
    argumentAssignment: [{ name: 'OpCode', value: '16777217' }],
};
const enabled = { engType: 'enumeration', name: 'Enabled', enumValue: [{ value: '0', label: 'DISABLED' }, { value: '1', label: 'ENABLED' }] };
const groupConfig = { engType: 'aggregate', name: 'GroupConfig', member: [{ name: 'enabled', type: enabled }, { name: 'min', type: unsigned(32) }] };
const sectionConfigs: YamcsCommandInfo = {
    name: 'SECTION_CONFIGS_PRM_SET',
    qualifiedName: '/BigData_YamcsDeployment/CdhCore/tlmSend/SECTION_CONFIGS_PRM_SET',
    baseCommand: fprimeCommand,
    argument: [{
        name: 'val',
        type: {
            engType: 'aggregate[]', name: 'SectionConfigs', dimensions: [{ fixedValue: '2' }],
            elementType: { engType: 'aggregate[]', name: 'GroupConfigs', dimensions: [{ fixedValue: '4' }], elementType: groupConfig },
        },
    }],
    argumentAssignment: [{ name: 'OpCode', value: '16801800' }],
};

function command(info: YamcsCommandInfo, args: CommandValue['args']): CommandValue {
    const def = Dictionary.fromProto(yamcsDictionary('fprime-project', [info])).get('').getCommand(info.qualifiedName!)!;
    return { def, args };
}

describe('yamcsDictionary', () => {
    test('keys commands by qualified name and leaves out assigned arguments', () => {
        const proto = yamcsDictionary('fprime-project', [noOpString]);
        expect(proto.id).toBe('fprime-project');
        expect(proto.head?.type).toBe('yamcs');

        const def = Dictionary.fromProto(proto).get('').getCommand('/BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING');
        expect(def).toMatchObject({
            component: '/BigData_YamcsDeployment/CdhCore/cmdDisp',
            mnemonic: 'CMD_NO_OP_STRING',
            arguments: [{ name: 'arg1', type: { kind: Def.TypeKind.string } }],
            metadata: {
                qualifiedName: '/BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING',
                assignments: { CCSDS_APID: '0', OpCode: '16777217' },
            },
        });
        expect(def?.opcode).toBeUndefined();
    });

    test('converts nested arrays, structs, enums, floats, odd-width integers, and binary and time as text', () => {
        const def = command(sectionConfigs, []).def;
        const outer = def.arguments[0].type as Def.ArrayType;
        const inner = outer.type as Def.ArrayType;
        const fields = (inner.type as Def.ObjectType).fields;
        expect([outer.size, inner.size]).toEqual([2, 4]);
        expect(fields.map((f) => f.name)).toEqual(['enabled', 'min']);
        expect([...(fields[0].type as Def.EnumType).values.keys()]).toEqual(['DISABLED', 'ENABLED']);

        // An 11-bit unsigned integer fits a u16, limited to 11 bits
        const apid = command(ccsdsPacket, []).def.arguments[0].type;
        expect(apid).toEqual({ kind: Def.TypeKind.u16, min: 0, max: 2047 });

        const float = { ...noOpString, argument: [{ name: 'seed', type: { engType: 'float', dataEncoding: { sizeInBits: 32 } } }] };
        expect(command(float, []).def.arguments[0].type).toEqual({ kind: Def.TypeKind.f32 });

        const text = { ...noOpString, argument: [{ name: 'data', type: { engType: 'binary' } }, { name: 'at', type: { engType: 'time' } }] };
        expect(command(text, []).def.arguments.map((a) => a.type)).toEqual([{ kind: Def.TypeKind.string }, { kind: Def.TypeKind.string }]);
    });

    test('keeps a range with one end, taking the other from the width', () => {
        const ranged = { ...noOpString, argument: [{ name: 'count', type: { ...unsigned(32), rangeMin: 5 } }] };
        expect(command(ranged, []).def.arguments[0].type).toEqual({ kind: Def.TypeKind.u32, min: 5, max: 2 ** 32 - 1 });
        const signedRanged = { ...noOpString, argument: [{ name: 'count', type: { engType: 'integer', signed: true, dataEncoding: { sizeInBits: 16 }, rangeMax: 10 } }] };
        expect(command(signedRanged, []).def.arguments[0].type).toEqual({ kind: Def.TypeKind.i16, min: -32768, max: 10 });
    });

    test('keeps descriptions and string limits when the mission database has them', () => {
        const described = {
            ...noOpString,
            shortDescription: 'No-op string command',
            argument: [{ name: 'arg1', description: 'The String command argument', type: { engType: 'string', name: 'string40', maxChars: 40 } }],
        };
        const def = command(described, []).def;
        expect(def.metadata?.description).toBe('No-op string command');
        expect(def.arguments[0]).toEqual({
            name: 'arg1',
            type: { kind: Def.TypeKind.string, maxLength: 40 },
            metadata: { description: 'The String command argument' },
        });
    });

    test('puts a base command\'s arguments before the command\'s own, as YAMCS does', () => {
        const base: YamcsCommandInfo = { name: 'BASE', qualifiedName: '/S/BASE', argument: [{ name: 'first', type: unsigned(8) }] };
        const def = command({ name: 'C', qualifiedName: '/S/C', baseCommand: base, argument: [{ name: 'second', type: unsigned(8) }] }, []).def;
        expect(def.arguments.map((a) => a.name)).toEqual(['first', 'second']);
    });

    test('keeps the verifiers YAMCS runs for a command', () => {
        // Both commands have a verifier with the stage Complete, and YAMCS runs the one from the base command
        const base: YamcsCommandInfo = {
            name: 'BASE', qualifiedName: '/S/BASE',
            verifier: [{ stage: 'Complete', onSuccess: 'SUCCESS', onFail: 'FAIL', onTimeout: 'FAIL', checkWindow: { timeToStopChecking: '60000' } }],
        };
        const own: YamcsCommandInfo['verifier'] = [{ stage: 'Complete' }, { stage: 'Failed', onSuccess: 'FAIL' }];
        const def = command({ name: 'C', qualifiedName: '/S/C', baseCommand: base, verifier: own }, []).def;
        expect(def.metadata?.verifiers).toEqual([{ stage: 'Complete', onSuccess: 'SUCCESS', onFail: 'FAIL', onTimeout: 'FAIL' }, { stage: 'Failed', onSuccess: 'FAIL' }]);
    });

    test('marks a command whose arguments it cannot convert', () => {
        const grid = { engType: 'integer[]', name: 'Grid', dimensions: [{ fixedValue: '2' }, { fixedValue: '2' }], elementType: unsigned(8) };
        const gridded = { ...noOpString, argument: [{ name: 'cells', type: grid }] };
        expect(command(gridded, []).def.metadata?.error).toBe('Grid isn\'t a fixed-size array with one dimension, which isn\'t supported');
    });
});

describe('YamcsLanguage', () => {
    // A YAMCS language that parses each line of a cell with the dictionary of an instance that has the given commands
    class Parsed extends YamcsLanguage {
        private cell(lines: string[]) {
            const lineAt = (line: number | vscode.Position) => ({ text: lines[Number(line)], lineNumber: Number(line) } as vscode.TextLine);
            const document: Partial<vscode.TextDocument> = { uri: { toString: () => 'cell' } as vscode.Uri, version: 1, lineCount: lines.length, lineAt };
            return document as vscode.TextDocument;
        }

        expressionsOn(commands: YamcsCommandInfo[], ...lines: string[]) {
            return this.parse(this.cell(lines), Dictionary.fromProto(yamcsDictionary('instance', commands)), new NextTokenExpression());
        }

        // The qualified name of the command on each line
        commandsOn(commands: YamcsCommandInfo[], ...lines: string[]) {
            return this.expressionsOn(commands, ...lines).map((expr) => expr.def?.metadata?.qualifiedName);
        }

        // The problems the editor reports for the cell
        async problemsOn(commands: YamcsCommandInfo[], ...lines: string[]) {
            let problems: vscode.Diagnostic[] = [];
            this.diagnostics = { set: (_uri: vscode.Uri, reported: vscode.Diagnostic[]) => { problems = reported; } } as Partial<vscode.DiagnosticCollection> as vscode.DiagnosticCollection;
            this.dictionaryProvider.active = Dictionary.fromProto(yamcsDictionary('instance', commands));
            await this.get(this.cell(lines));
            return problems.map((problem) => problem.message);
        }
    }

    const item: Partial<DictionaryLanguageItem> = {
        api: { onDictionaryChange: () => ({ dispose: () => { } }) } as Partial<Hermes.Api> as Hermes.Api,
        onDictionaryChanged: () => ({ dispose: () => { } }),
    };

    test('finds a command without its top-level space system when the instance has only one', () => {
        const yamcs = new Parsed(item as DictionaryLanguageItem);
        const refNoOp = { name: 'CMD_NO_OP', qualifiedName: '/Ref_Ref/CdhCore/cmdDisp/CMD_NO_OP' };
        const bigDataNoOp = { name: 'CMD_NO_OP', qualifiedName: '/BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP' };
        const switchVoltageOn = { name: 'SWITCH_VOLTAGE_ON', qualifiedName: '/YSS/SIMULATOR/SWITCH_VOLTAGE_ON' };
        // The same line works on instances of different deployments, and a qualified name still works
        expect(yamcs.commandsOn([refNoOp], 'CdhCore/cmdDisp/CMD_NO_OP', '/Ref_Ref/CdhCore/cmdDisp/CMD_NO_OP'))
            .toEqual([refNoOp.qualifiedName, refNoOp.qualifiedName]);
        expect(yamcs.commandsOn([bigDataNoOp], 'CdhCore/cmdDisp/CMD_NO_OP')).toEqual([bigDataNoOp.qualifiedName]);
        // When the instance has two top-level space systems, a line has to name the one it means
        expect(yamcs.commandsOn([refNoOp, switchVoltageOn], 'CdhCore/cmdDisp/CMD_NO_OP')).toEqual([undefined]);
        yamcs.dispose();
    });

    test('lets a line leave out trailing arguments that have a default, and sends only the arguments it has', async () => {
        const yamcs = new Parsed(item as DictionaryLanguageItem);
        const setMode = {
            name: 'SET_MODE', qualifiedName: '/S/SET_MODE',
            argument: [{ name: 'mode', type: unsigned(8) }, { name: 'state', type: enabled, initialValue: 'ENABLED' }],
        };
        const [full, short, empty] = yamcs.expressionsOn([setMode], 'SET_MODE 1 DISABLED', 'SET_MODE 1', 'SET_MODE');
        expect(yamcsArguments(full.parse())).toEqual({ mode: { numberValue: 1 }, state: { stringValue: 'DISABLED' } });
        expect(yamcsArguments(short.parse())).toEqual({ mode: { numberValue: 1 } });
        expect(await yamcs.problemsOn([setMode], 'SET_MODE 1')).toEqual([]);
        // mode has no default, so a line still has to give it
        expect(() => empty.parse()).toThrow('Expected 2 arguments but got 0');
        yamcs.dispose();
    });
});

test('Offline mode keeps a YAMCS dictionary with its id and commands, and removing it deletes its file', async () => {
    const context = { storageUri: { path: '/storage' } } as vscode.ExtensionContext;
    const log = { debug: () => { }, info: () => { }, warn: () => { }, error: () => { } };
    // Two commands without opcodes, where ccsdsPacket's 11-bit argument has a range
    const dictionary = yamcsDictionary('fprime-project', [noOpString, ccsdsPacket]);
    await (await Offline.activate(context, log)).addDictionary(dictionary);
    expect([...mockFiles.keys()]).toEqual(['/storage/fprime-project.dictionary.pb']);

    const offline = await Offline.activate(context, log);
    const commands = (dict: Proto.IDictionary) => [...Dictionary.fromProto(dict).get('').getCommands()];
    expect(commands(await offline.getDictionary('fprime-project'))).toEqual(commands(dictionary));
    await offline.removeDictionary('fprime-project');
    expect(mockFiles.size).toBe(0);
});

test('Offline mode deletes the file of a removed dictionary only if it saved one', async () => {
    const offline = await Offline.activate({ storageUri: { path: '/storage' } } as vscode.ExtensionContext, { debug: () => { }, info: () => { }, warn: () => { }, error: () => { } });
    // Offline mode saves a dictionary added without an id. It keeps the F Prime dictionary built from a YAMCS
    // dictionary in memory only.
    const saved = await offline.addDictionary({ head: { name: 'saved', type: 'fprime' } });
    await offline.addDictionary({ id: 'fprime-project:fprime', head: { name: 'fprime-project (F Prime)', type: 'fprime' } });
    expect(mockFiles.size).toBe(1);

    await offline.removeDictionary(saved);
    await offline.removeDictionary('fprime-project:fprime');
    expect(mockFiles.size).toBe(0);
});

test('YAMCS mode connects with its dictionary and warns when it cannot save the dictionary', async () => {
    jest.spyOn(YamcsClient.prototype, 'waitForReady').mockResolvedValue(undefined);
    jest.spyOn(YamcsClient.prototype, 'listInstances').mockResolvedValue([{ name: 'fprime-project', state: 'RUNNING', processors: [{ name: 'realtime' }] }]);
    jest.spyOn(YamcsClient.prototype, 'listTelemetered').mockResolvedValue([]);
    jest.spyOn(YamcsClient.prototype, 'listCommands').mockResolvedValue([noOpString]);
    jest.spyOn(YamcsClient.prototype, 'listLinkParameters').mockResolvedValue([]);
    jest.spyOn(YamcsClient.prototype, 'listFileTransferServices').mockResolvedValue([]);
    jest.spyOn(vscode.workspace.fs, 'writeFile').mockRejectedValue(new Error('disk full'));
    const warn = jest.fn();
    const api = await new YamcsBackendProvider().provideBackendApi(
        { address: 'localhost:1', processor: 'realtime' },
        { storageUri: { path: '/storage' } } as vscode.ExtensionContext,
        { debug: () => { }, info: () => { }, warn, error: () => { } },
    );
    expect(Object.keys(await api.allDictionaries())).toEqual(['fprime-project']);
    expect(warn).toHaveBeenCalledWith('Could not save YAMCS dictionary fprime-project: Error: disk full');
    api.dispose();
});

describe('argumentValue', () => {
    test('converts scalars', () => {
        expect(argumentValue('hello')).toEqual({ stringValue: 'hello' });
        expect(argumentValue(6.5)).toEqual({ numberValue: 6.5 });
        expect(argumentValue(true)).toEqual({ boolValue: true });
        expect(argumentValue(Long.MAX_UNSIGNED_VALUE)).toEqual({ stringValue: '18446744073709551615' });
    });

    test('converts arrays and structs', () => {
        expect(argumentValue([{ enabled: 1, min: 0 }])).toEqual({
            listValue: { values: [{ structValue: { fields: { enabled: { numberValue: 1 }, min: { numberValue: 0 } } } }] },
        });
        expect(argumentValue(new Uint8Array([1, 2]))).toEqual({ listValue: { values: [{ numberValue: 1 }, { numberValue: 2 }] } });
    });
});

// A command history attribute as YAMCS records it
const attr = (name: string, value: string) => ({ name, value: { type: 'STRING' as const, stringValue: value } });
const queued = [attr('Acknowledge_Queued_Status', 'OK'), attr('TransmissionConstraints_Status', 'NA'), attr('Acknowledge_Released_Status', 'OK')];
const history = (...attrs: ReturnType<typeof attr>[]): YamcsCommandHistoryEntry => ({
    id: '1792010844598-0:0:0:0:0:0:0:1-4',
    commandName: '/BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING',
    attr: attrs,
});

// The history entry of a command that YAMCS has sent. verifiers has the status of each verifier YAMCS has started,
// keyed by stage. verdict and reason are the status and message of CommandComplete, when YAMCS has recorded it.
function sentCommand(verifiers: Record<string, string> = {}, verdict?: string, reason?: string) {
    const steps = Object.entries(verifiers).map(([stage, status]) => attr(`Verifier_${stage}_Status`, status));
    const complete = verdict ? [attr('CommandComplete_Status', verdict)] : [];
    const message = reason ? [attr('CommandComplete_Message', reason)] : [];
    return history(...queued, ...steps, attr('Acknowledge_Sent_Status', 'OK'), ...complete, ...message);
}

// The verifiers that three mission databases give a command. In fprime, Complete completes the command when it
// passes and Failed fails the command when it passes.
const fprime: Verifier[] = [{ stage: 'Dispatched', onFail: 'FAIL' }, { stage: 'Complete', onSuccess: 'SUCCESS', onFail: 'FAIL' }, { stage: 'Failed', onSuccess: 'FAIL' }];
const one: Verifier[] = [{ stage: 'Complete', onSuccess: 'SUCCESS' }];
const plain: Verifier[] = [{ stage: 'Accepted' }];
// CMD_NO_OP_STRING with a verifier that completes the command when it passes
const verified: YamcsCommandInfo = { ...noOpString, verifier: [{ stage: 'Complete', onSuccess: 'SUCCESS' }] };

describe('commandSent', () => {
    test('waits for Acknowledge_Sent', () => {
        expect(commandSent(history(...queued))).toBe(false);
        expect(commandSent(history(...queued, attr('Acknowledge_Sent_Status', 'OK')))).toBe(true);
    });

    test('throws the reason a step failed', () => {
        // What YAMCS records when no link is up to send the command. It fails the command, which cancels the verifiers it had started.
        const cancelled = [attr('Verifier_Complete_Status', 'CANCELLED'), attr('Verifier_Failed_Status', 'CANCELLED')];
        const failed = [attr('CommandComplete_Status', 'NOK'), attr('CommandComplete_Message', 'no link available')];
        const noLink = history(...queued, ...cancelled, attr('Acknowledge_Sent_Status', 'NOK'), attr('Acknowledge_Sent_Message', 'no link available'), ...failed);
        expect(() => commandSent(noLink)).toThrow(
            'YAMCS did not send /BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING: Acknowledge_Sent NOK, no link available');
    });

    test('counts a sent command as sent whatever later steps record', () => {
        // A verifier failed the command after YAMCS sent it
        expect(commandSent(sentCommand({ Complete: 'CANCELLED', Failed: 'OK' }, 'NOK', 'EXECUTION_ERROR'))).toBe(true);
    });
});

describe('commandComplete', () => {
    test('waits while a verifier is waiting, or has ended with an action and the verdict is still to come', () => {
        expect(commandComplete(sentCommand({ Dispatched: 'PENDING', Complete: 'PENDING', Failed: 'PENDING' }), fprime)).toBe(false);
        // A verifier whose check window has not opened yet
        expect(commandComplete(sentCommand({ Accepted: 'SCHEDULED' }), plain)).toBe(false);
        // YAMCS has not recorded Received yet, which it does once Accepted has passed
        expect(commandComplete(sentCommand({ Accepted: 'OK' }), [...plain, { stage: 'Received' }])).toBe(false);
        // A verifier ended with an action, and YAMCS has not recorded the verdict that follows
        expect(commandComplete(sentCommand({ Complete: 'OK' }), one)).toBe(false);
        expect(commandComplete(sentCommand({ Dispatched: 'NOK' }), fprime)).toBe(false);
        expect(commandComplete(sentCommand({ Complete: 'TIMEOUT' }), [{ stage: 'Complete', onTimeout: 'FAIL' }])).toBe(false);
    });

    test('completes on an OK verdict and throws YAMCS\'s reason on any other', () => {
        // Dispatched, which has no action for a timeout, timed out before the verdict
        expect(commandComplete(sentCommand({ Dispatched: 'TIMEOUT', Complete: 'OK', Failed: 'CANCELLED' }, 'OK'), fprime)).toBe(true);
        expect(() => commandComplete(sentCommand({ Dispatched: 'OK', Complete: 'CANCELLED', Failed: 'OK' }, 'NOK', 'EXECUTION_ERROR'), fprime)).toThrow(
            '/BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING failed: CommandComplete NOK, EXECUTION_ERROR');
    });

    test('says the result is unknown when a verifier fails or times out with no action', () => {
        // The other two verifiers are still waiting
        expect(() => commandComplete(sentCommand({ Dispatched: 'TIMEOUT', Complete: 'PENDING', Failed: 'PENDING' }), fprime)).toThrow(
            '/BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING: Verifier_Dispatched TIMEOUT. '
            + 'YAMCS has no verdict for the command, so its result is unknown.');
        // A verifier that comes before the failed one is still waiting
        expect(() => commandComplete(sentCommand({ Complete: 'PENDING', Accepted: 'NOK' }), [...one, ...plain])).toThrow('Verifier_Accepted NOK. YAMCS has no verdict');
    });

    test('counts a command as complete once no verifier is waiting and no verdict is to come', () => {
        expect(commandComplete(sentCommand(), [])).toBe(true);
        expect(commandComplete(sentCommand({ Accepted: 'OK' }), plain)).toBe(true);
    });
});

describe('commandState', () => {
    // A step's status and time as YAMCS records them. ms is the time since YAMCS queued the command.
    const at = (step: string, status: string, ms: number) => [attr(`${step}_Status`, status), attr(`${step}_Time`, new Date(Date.UTC(2026, 9, 12, 12) + ms).toISOString())];
    const released = [...at('Acknowledge_Queued', 'OK', 0), ...at('TransmissionConstraints', 'NA', 0), ...at('Acknowledge_Released', 'OK', 1)];
    // YAMCS starts a command's verifiers before it sends the command, so it lists them before Acknowledge_Sent.
    // A waiting verifier has the time YAMCS started it.
    const waiting = history(...released, ...['Dispatched', 'Complete', 'Failed'].flatMap((stage) => at(`Verifier_${stage}`, 'PENDING', 1)), ...at('Acknowledge_Sent', 'OK', 19));
    const failed = history(
        ...released, ...at('Verifier_Dispatched', 'OK', 943), ...at('Verifier_Complete', 'CANCELLED', 946), ...at('Verifier_Failed', 'OK', 945),
        ...at('Acknowledge_Sent', 'OK', 14), ...at('CommandComplete', 'NOK', 946), attr('CommandComplete_Message', 'EXECUTION_ERROR'));
    const name = '/BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING';

    test('labels a command issued, then with its newest step that passed, then with YAMCS\'s verdict', () => {
        expect(commandState(history(), fprime).label).toBe('issued');
        expect(commandState(waiting, fprime).label).toBe('Sent');
        // With a link that sends at once, YAMCS can list Acknowledge_Sent before Acknowledge_Released with the same time
        const sentFirst = history(...at('Acknowledge_Queued', 'OK', 0), ...at('Acknowledge_Sent', 'OK', 1), ...at('Acknowledge_Released', 'OK', 1));
        expect(commandState(sentFirst, fprime).label).toBe('Sent');
        expect(commandState(history(...released, ...at('CommandComplete', 'OK', 946)), fprime).label).toBe('completed');
        expect(commandState(failed, fprime)).toMatchObject({ label: 'failed · EXECUTION_ERROR', passed: false });
        expect(commandState(history(...at('CommandComplete', 'NOK', 0)), fprime).label).toBe('failed');
    });

    test('lists the steps in time order with their UTC times and the time since the first, and the verdict in place of the verifiers that end the command', () => {
        expect(commandState(waiting, fprime).detail).toBe([
            '✓ Queued         2026-10-12T12:00:00.000Z    +0 ms',
            '✓ Released       2026-10-12T12:00:00.001Z    +1 ms',
            '✓ Sent           2026-10-12T12:00:00.019Z   +19 ms',
            '○ Dispatched     waiting',
            '○ Completed      waiting',
            '',
            name,
            'id 1792010844598-0:0:0:0:0:0:0:1-4',
        ].join('\n'));
        expect(commandState(failed, fprime).detail).toBe([
            '✓ Queued         2026-10-12T12:00:00.000Z     +0 ms',
            '✓ Released       2026-10-12T12:00:00.001Z     +1 ms',
            '✓ Sent           2026-10-12T12:00:00.014Z    +14 ms',
            '✓ Dispatched     2026-10-12T12:00:00.943Z   +943 ms',
            '✗ Failed         2026-10-12T12:00:00.946Z   +946 ms   EXECUTION_ERROR',
            '',
            name,
            'id 1792010844598-0:0:0:0:0:0:0:1-4',
        ].join('\n'));
        // A verifier that ends the command when it passes gets a row of its own when it fails or times out
        const timedOut = history(...released, ...at('Verifier_Complete', 'TIMEOUT', 60001), ...at('Acknowledge_Sent', 'OK', 19));
        expect(commandState(timedOut, one).detail).toContain('✗ Complete     2026-10-12T12:01:00.001Z   +60.0 s   TIMEOUT');
        // A verifier without an onSuccess action doesn't end the command, so there is no verdict to wait for
        const accepted = history(...released, ...at('Verifier_Accepted', 'PENDING', 1), ...at('Acknowledge_Sent', 'OK', 19));
        expect(commandState(accepted, plain).detail).not.toContain('Completed');
        // YAMCS has its verdict and has not cancelled the other verifier yet
        const decided = history(...released, ...at('Verifier_Failed', 'PENDING', 1), ...at('Acknowledge_Sent', 'OK', 19), ...at('CommandComplete', 'OK', 946));
        expect(commandState(decided, fprime).detail).not.toContain('waiting');
        // A verifier that YAMCS cancelled or did not run has no row
        const skipped = history(...released, ...at('Verifier_Dispatched', 'CANCELLED', 2), ...at('Verifier_Accepted', 'DISABLED', 2));
        expect(commandState(skipped, fprime).detail).toBe(commandState(history(...released), fprime).detail);
    });
});

describe('YAMCS commands', () => {
    // Hermes's YAMCS backend with its client stubbed, so a test sees each command the backend issues. Every look at
    // a command's history shows that YAMCS sent it and recorded no verifier, which completes a command without verifiers.
    async function backend() {
        jest.spyOn(YamcsClient.prototype, 'waitForReady').mockResolvedValue(undefined);
        // An instance gets a connection when it is running and has the processor that the settings below pick
        const processors = [{ name: 'other-processor' }];
        jest.spyOn(YamcsClient.prototype, 'listInstances').mockResolvedValue([
            { name: 'fprime-project', state: 'RUNNING', processors },
            { name: 'stopped', state: 'OFFLINE', processors },
            { name: 'archive-only', state: 'RUNNING', processors: [] },
            { name: 'other-instance', state: 'RUNNING', processors },
        ]);
        jest.spyOn(YamcsClient.prototype, 'listTelemetered').mockResolvedValue([]);
        jest.spyOn(YamcsClient.prototype, 'listCommands').mockResolvedValue([noOpString]);
        jest.spyOn(YamcsClient.prototype, 'listLinkParameters').mockResolvedValue([]);
        // fprime-project's first file transfer service can upload, and other-instance has none
        jest.spyOn(YamcsClient.prototype, 'listFileTransferServices')
            .mockImplementation(async (instance) => instance === 'fprime-project' ? [{ capabilities: { upload: true } }] : []);
        // A cell subscribes to YAMCS's events while it runs, and these tests raise none
        jest.spyOn(YamcsClient.prototype, 'subscribeEvents').mockReturnValue(() => { });
        jest.spyOn(YamcsClient.prototype, 'listEvents').mockResolvedValue([]);
        const issue = jest.spyOn(YamcsClient.prototype, 'issueCommand')
            .mockImplementation(async (_instance, _processor, _name, _args, _origin, sequenceNumber) => `id-${sequenceNumber}`);
        const get = jest.spyOn(YamcsClient.prototype, 'getCommand')
            .mockResolvedValue(history(...queued, attr('Acknowledge_Sent_Status', 'OK')));
        const api = await new YamcsBackendProvider().provideBackendApi(
            { address: 'localhost:1', processor: 'other-processor' },
            {} as vscode.ExtensionContext,
            { debug: () => { }, info: () => { }, warn: () => { }, error: () => { } },
        );
        return { api, fsw: (await api.allFsw())[0], issue, get };
    }

    test('offers one connection per running instance with the processor, with the dictionary built from its commands and an uplink if it can upload', async () => {
        const { api } = await backend();
        const fsws = await api.allFsw();
        expect(fsws.map(({ id, type, dictionary, uplink }) => ({ id, type, dictionary, uplink: !!uplink }))).toEqual([
            { id: 'fprime-project', type: 'yamcs', dictionary: 'fprime-project', uplink: true },
            { id: 'other-instance', type: 'yamcs', dictionary: 'other-instance', uplink: false },
        ]);
        expect(await api.getFsw('other-instance')).toBe(fsws[1]);
        expect((await api.allDictionaries())['other-instance']).toMatchObject({ name: 'other-instance', type: 'yamcs' });
        const lists: Hermes.Fsw[][] = [];
        api.onFswChange((fsws) => lists.push(fsws));
        expect(lists).toEqual([fsws]);
        api.dispose();
    });

    test('issues a command in its connection\'s instance', async () => {
        const { api, issue, get } = await backend();
        const fsw = await api.getFsw('other-instance');
        // F Prime cells issue each command through fsw.command, and YAMCS cells through fsw.sequence
        await fsw.command!(command(noOpString, ['a']));
        await fsw.sequence!({ language: 'yamcs', commands: [command(noOpString, ['b'])] });
        expect(issue.mock.calls.map(([instance]) => instance)).toEqual(['other-instance', 'other-instance']);
        expect(get.mock.calls.map(([instance]) => instance)).toEqual(['other-instance', 'other-instance']);
        api.dispose();
    });

    test('issues each command by its qualified name once the one before has completed', async () => {
        const { api, fsw, issue, get } = await backend();
        // YAMCS has only queued the first command when the backend first looks. At the second look YAMCS has sent
        // it and its verifier is waiting, and at the third it has its verdict.
        get.mockResolvedValueOnce(history(...queued))
            .mockResolvedValueOnce(sentCommand({ Complete: 'PENDING' }))
            .mockResolvedValueOnce(sentCommand({ Complete: 'OK' }, 'OK'));
        const sent = await fsw.sequence!({ language: 'yamcs', commands: [command(verified, ['a']), command(noOpString, ['b'])] });

        expect(sent).toBe(true);
        const name = '/BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING';
        expect(issue.mock.calls).toEqual([
            ['fprime-project', 'other-processor', name, { arg1: { stringValue: 'a' } }, expect.any(String), 0],
            ['fprime-project', 'other-processor', name, { arg1: { stringValue: 'b' } }, expect.any(String), 1],
        ]);
        // All three looks at the first command's history come before the second command
        expect(get.mock.calls.map(([, id]) => id)).toEqual(['id-0', 'id-0', 'id-0', 'id-1']);
        expect(get.mock.invocationCallOrder[2]).toBeLessThan(issue.mock.invocationCallOrder[1]);
        api.dispose();
    });

    test('refuses to run a cell on Automatic while several instances are connected', async () => {
        const { api } = await backend();
        const cells = new Cells(api, []);
        const { cell, execution } = notebookCell();
        const { token } = tokenSource();

        await expect(cells.execute(cell, execution, token))
            .rejects.toThrow("Several YAMCS instances are connected. Pick this cell's target from its status bar.");
        const [item] = await cells.provideCellStatusBarItems(cell, token);
        expect(item.text).toBe('$(circle-large-outline)');
        cells.dispose();
        api.dispose();
    });

    test('shows each cell its own target, listing the connections once', async () => {
        const { api } = await backend();
        const allFsw = jest.spyOn(api, 'allFsw');
        const cells = new Cells(api, []);
        const { token } = tokenSource();
        const shown: string[] = [];
        for (const fsw of ['fprime-project', 'other-instance']) {
            const cell: Partial<vscode.NotebookCell> = { metadata: { hermes: { fsw } } };
            const [item] = await cells.provideCellStatusBarItems(cell as vscode.NotebookCell, token);
            shown.push(item.text);
        }
        expect(shown).toEqual(['$(vm-active) fprime-project', '$(vm-active) other-instance']);
        expect(allFsw).toHaveBeenCalledTimes(1);
        cells.dispose();
        api.dispose();
    });

    test('sets the target of every F Prime and YAMCS cell in the active notebook', async () => {
        const { api } = await backend();
        // The stopped instance has no connection, only its dictionary and the F Prime dictionary built from it
        await api.addDictionary(yamcsDictionary('stopped', [noOpString]));
        await api.addDictionary({ ...new Dictionary({ name: 'stopped (F Prime)', type: 'fprime' }).toProto(), id: 'stopped:fprime' });
        NotebookController.registerCommands(api);
        const cell = (index: number, languageId: string, metadata = {}): Partial<vscode.NotebookCell> =>
            ({ index, metadata, document: { languageId } as vscode.TextDocument });
        // The F Prime cell already has a target, and other metadata that the command should keep
        const cells = [cell(0, 'fprime', { owner: 'ops', hermes: { fsw: 'fprime-project', note: 'x' } }), cell(1, 'python'), cell(2, 'yamcs')];
        const notebook: Partial<vscode.NotebookDocument> = { uri: {} as vscode.Uri, getCells: () => cells as vscode.NotebookCell[] };
        jest.replaceProperty(vscode.window, 'activeNotebookEditor', { notebook } as vscode.NotebookEditor);
        // The user picks the second connection
        const pick = jest.mocked(vscode.window.showQuickPick as (items: readonly vscode.QuickPickItem[]) => Thenable<vscode.QuickPickItem | undefined>)
            .mockImplementation(async (items) => items[1]);
        const applyEdit = jest.spyOn(vscode.workspace, 'applyEdit');

        await mockCommands.get('hermes.notebook.setCellTargets')!();
        expect(pick.mock.calls[0][0]).toEqual([
            { label: 'fprime-project' }, { label: 'other-instance' }, { label: 'stopped', description: 'not connected' },
        ]);
        expect((applyEdit.mock.calls[0][0] as vscode.WorkspaceEdit & { edits: vscode.NotebookEdit[] }).edits).toEqual([
            { index: 0, newCellMetadata: { owner: 'ops', hermes: { fsw: 'other-instance', note: 'x' } } },
            { index: 2, newCellMetadata: { hermes: { fsw: 'other-instance' } } },
        ]);
        api.dispose();
    });

    test('offers each instance that has a dictionary but no connection as a target, and refuses to run a cell on it', async () => {
        const { api: yamcs, issue } = await backend();
        const offline = await Offline.activate({} as vscode.ExtensionContext, { debug: () => { }, info: () => { }, warn: () => { }, error: () => { } });
        const pick = jest.mocked(vscode.window.showQuickPick as (items: Promise<vscode.QuickPickItem[]>) => Thenable<undefined>)
            .mockResolvedValue(undefined);
        const cell: Partial<vscode.NotebookCell> = { metadata: { hermes: { fsw: 'stopped' } }, document: {} as vscode.TextDocument };
        const { token } = tokenSource();

        const offered: vscode.QuickPickItem[][] = [];
        for (const api of [offline, yamcs]) {
            // A dictionary for the stopped instance, which has no connection in either mode
            await api.addDictionary(yamcsDictionary('stopped', [noOpString]));
            const cells = new Cells(api, []);
            mockCommands.get('hermes.notebook.yamcs.select')!(cell);
            // The picker lists Automatic, Custom and a separator before the targets
            offered.push((await pick.mock.lastCall![0]).slice(3).map(({ label, description }) => ({ label, description })));
            await expect(cells.execute(cell as vscode.NotebookCell, {} as vscode.NotebookCellExecution, token))
                .rejects.toThrow('No target FSW set on this cell (or connected)');
            cells.dispose();
        }
        expect(offered).toEqual([
            [{ label: 'stopped', description: 'not connected' }],
            [{ label: 'fprime-project' }, { label: 'other-instance' }, { label: 'stopped', description: 'not connected' }],
        ]);
        expect(issue).not.toHaveBeenCalled();
        yamcs.dispose();
    });

    test('parses each cell with the dictionary of the instance it targets', async () => {
        // The API that the extensions use, with YAMCS mode as its only mode
        const { api: yamcs } = await backend();
        // Connecting shows the health of YAMCS's links, which subscribes to their parameters
        jest.spyOn(YamcsClient.prototype, 'subscribeParameters').mockReturnValue(() => { });
        const api = new VscodeApi({} as vscode.ExtensionContext, { debug: () => { }, info: () => { }, warn: () => { }, error: () => { } });
        api.registerBackendProvider({ type: 'yamcs', title: 'YAMCS', icon: 'remote', promptForState: async () => ({}), provideBackendApi: async () => yamcs });
        // A language that records the name of the dictionary it last parsed each document with
        class Names extends Language.SequenceLanguage<Expression> {
            parsedWith = new Map<string, string | undefined>();
            protected parse(document: vscode.TextDocument, dictionary: Dictionary | undefined) {
                this.parsedWith.set(document.uri.toString(), dictionary?.name);
                return [];
            }
        }
        const item: Partial<DictionaryLanguageItem> = {
            api, dictionarySections: ['.commands'], active: new Dictionary({ name: 'selected' }), onDictionaryChanged: () => ({ dispose: () => { } }),
        };
        const language = new Names('yamcs', item as DictionaryLanguageItem);
        // VS Code asks for a document's tokens again, which parses it, when the language says they changed
        const tokensChanged = jest.fn();
        language.onDidChangeSemanticTokens(tokensChanged);

        // A notebook with a cell that targets an instance and a cell on Automatic
        const document = (uri: string) => ({ uri: { toString: () => uri }, version: 1 } as vscode.TextDocument);
        const target = { fsw: 'other-instance' };
        const cells: Partial<vscode.NotebookCell>[] = [{ metadata: { hermes: target }, document: document('targeted') }, { metadata: {}, document: document('automatic') }];
        const notebook: Partial<vscode.NotebookDocument> = { getCells: () => cells as vscode.NotebookCell[] };
        jest.replaceProperty(vscode.workspace, 'notebookDocuments', [notebook as vscode.NotebookDocument]);
        const parsedWith = async (uri: string) => {
            await language.provideDocumentExpressions(document(uri));
            return language.parsedWith.get(uri);
        };

        // Before YAMCS mode connects, the targeted instance has no dictionary, so the cell parses with none
        expect(await parsedWith('targeted')).toBeUndefined();
        // Connecting has VS Code ask for the cell's tokens again, and the cell then parses with its instance's dictionary
        await api.update('yamcs', {});
        expect(tokensChanged).toHaveBeenCalledTimes(1);
        expect(await parsedWith('targeted')).toBe('other-instance');
        // A cell on Automatic parses with the selected dictionary
        expect(await parsedWith('automatic')).toBe('selected');

        // Picking another target changes the cell's metadata, and the cell parses again with that target's dictionary
        target.fsw = 'fprime-project';
        const change: Partial<vscode.NotebookDocumentCellChange> = { metadata: { hermes: target } };
        const event: Partial<vscode.NotebookDocumentChangeEvent> = { cellChanges: [change as vscode.NotebookDocumentCellChange] };
        const [onNotebookChange] = jest.mocked(vscode.workspace.onDidChangeNotebookDocument).mock.lastCall!;
        onNotebookChange(event as vscode.NotebookDocumentChangeEvent);
        expect(tokensChanged).toHaveBeenCalledTimes(2);
        expect(await parsedWith('targeted')).toBe('fprime-project');

        // A cell whose instance has no dictionary parses with none, until a dictionary for that instance is added
        target.fsw = 'stopped';
        expect(await parsedWith('targeted')).toBeUndefined();
        const added = new Promise((resolve) => api.onDictionaryChange(resolve));
        await api.addDictionary({ ...new Dictionary({ name: 'stopped' }).toProto(), id: 'stopped' });
        await added;
        expect(tokensChanged).toHaveBeenCalledTimes(3);
        expect(await parsedWith('targeted')).toBe('stopped');
        language.dispose();
        api.dispose();
    });

    test('refuses a command from a dictionary that did not come from YAMCS', async () => {
        const { api, fsw, issue } = await backend();
        const fromJson = { opcode: 0x1000001, component: 'CdhCore.cmdDisp', mnemonic: 'CMD_NO_OP_STRING', arguments: [] };
        await expect(fsw.command!({ def: fromJson, args: [] })).rejects.toThrow(
            'CdhCore.cmdDisp.CMD_NO_OP_STRING has no YAMCS qualified name. Select a dictionary built from YAMCS as this cell language\'s dictionary.');
        expect(issue).not.toHaveBeenCalled();
        api.dispose();
    });

    test('names the command YAMCS refuses, and sends nothing after it', async () => {
        const { api, fsw, issue } = await backend();
        const reason = 'Error when encoding command: String size + tag is greater that max size: 62>42';
        issue.mockImplementationOnce(async () => {
            throw Object.assign(new Error(`3 INVALID_ARGUMENT: ${reason}`), { details: reason });
        });
        await expect(fsw.sequence!({ language: 'yamcs', commands: [command(noOpString, ['é'.repeat(30)]), command(noOpString, ['b'])] }))
            .rejects.toThrow(`Could not issue /BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING: ${reason}`);
        expect(issue).toHaveBeenCalledTimes(1);
        api.dispose();
    });

    test('stops at a command YAMCS did not send', async () => {
        const { api, fsw, issue, get } = await backend();
        get.mockResolvedValue(history(...queued, attr('Acknowledge_Sent_Status', 'NOK')));
        await expect(fsw.sequence!({ language: 'yamcs', commands: [command(noOpString, ['a']), command(noOpString, ['b'])] }))
            .rejects.toThrow('Acknowledge_Sent NOK');
        expect(issue).toHaveBeenCalledTimes(1);
        api.dispose();
    });

    test('says YAMCS already sent the command when a cell is cancelled before the command completes', async () => {
        const { api, fsw, get } = await backend();
        get.mockResolvedValue(sentCommand({ Complete: 'PENDING' }));
        const { token, cancel } = tokenSource();
        const waiting = fsw.sequence!({ language: 'yamcs', commands: [command(verified, ['a'])] }, token);
        await waitFor(() => get.mock.calls.length >= 2, 1000);
        cancel();
        await expect(waiting).rejects.toThrow(
            'Cancelled before /BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING completed. YAMCS already sent it.');
        api.dispose();
    });

    test('says when a cancelled cell leaves a command with YAMCS', async () => {
        const { api, fsw, get } = await backend();
        get.mockResolvedValue(history(...queued));
        const { token, cancel } = tokenSource();
        const waiting = fsw.sequence!({ language: 'yamcs', commands: [command(noOpString, ['a'])] }, token);
        await waitFor(() => get.mock.calls.length >= 2, 1000);
        cancel();
        await expect(waiting).rejects.toThrow(
            'Cancelled before Hermes saw YAMCS send /BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING. YAMCS may already have sent it, or may send it later.');
        api.dispose();
    });

    test('lets the user stop a cell while YAMCS never answers the command', async () => {
        const { api, fsw, issue } = await backend();
        issue.mockImplementation(() => new Promise<string>(() => { }));
        const { token, cancel } = tokenSource();
        const waiting = fsw.sequence!({ language: 'yamcs', commands: [command(noOpString, ['a'])] }, token);
        await waitFor(() => issue.mock.calls.length >= 1, 1000);
        cancel();
        await expect(waiting).rejects.toThrow(
            'Cancelled before Hermes saw YAMCS send /BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING. YAMCS may already have sent it, or may send it later.');
        api.dispose();
    });

    test('lets the user stop a cell while YAMCS never answers about its history', async () => {
        const { api, fsw, get } = await backend();
        get.mockImplementation(() => new Promise<YamcsCommandHistoryEntry>(() => { }));
        const { token, cancel } = tokenSource();
        const waiting = fsw.sequence!({ language: 'yamcs', commands: [command(noOpString, ['a'])] }, token);
        await waitFor(() => get.mock.calls.length >= 1, 1000);
        cancel();
        await expect(waiting).rejects.toThrow(
            'Cancelled before Hermes saw YAMCS send /BigData_YamcsDeployment/CdhCore/cmdDisp/CMD_NO_OP_STRING. YAMCS may already have sent it, or may send it later.');
        api.dispose();
    });

    test('issues nothing once the cell is cancelled', async () => {
        const { api, fsw, issue } = await backend();
        const { token, cancel } = tokenSource();
        cancel();
        await expect(fsw.sequence!({ language: 'yamcs', commands: [command(noOpString, ['a'])] }, token)).rejects.toThrow('Cancelled');
        expect(issue).not.toHaveBeenCalled();
        api.dispose();
    });

    test('reports a command\'s state each time it changes, and once more when the command has passed', async () => {
        const { api, fsw, get } = await backend();
        // The first two looks show the same steps. At the last look YAMCS has failed to send the command.
        const looks = [history(...queued), history(...queued), history(...queued, attr('Acknowledge_Sent_Status', 'NOK'))];
        looks.forEach((look) => get.mockResolvedValueOnce(look));
        const onState = jest.fn();
        await expect(fsw.sequence!({ language: 'yamcs', commands: [command(verified, ['a'])] }, undefined, onState))
            .rejects.toThrow('YAMCS did not send');
        expect(onState.mock.calls).toEqual([looks[0], looks[2]].map((look) => [commandState(look, one)]));

        // An F Prime cell issues its commands through fsw.command. This command has no verifiers, so it passes once YAMCS has sent it.
        onState.mockClear();
        await fsw.command!(command(noOpString, ['a']), undefined, onState);
        const state = commandState(sentCommand(), []);
        expect(onState.mock.calls).toEqual([[state], [{ ...state, passed: true }]]);
        api.dispose();
    });

    test('draws each command\'s status after its line, and saves the statuses when the run ends, to draw after an edit or when the notebook opens again', async () => {
        const { api, get } = await backend();
        // YAMCS completes the first command, and fails the second 5 s later. The first command's status keeps
        // the 0.0 s it took.
        const now = jest.spyOn(Date, 'now').mockReturnValue(0);
        const completed = sentCommand({ Complete: 'OK' }, 'OK');
        const failed = sentCommand({}, 'NOK', 'EXECUTION_ERROR');
        get.mockResolvedValueOnce(completed).mockImplementation(async () => {
            now.mockReturnValue(5000);
            return failed;
        });
        const { cell, execution, decorations, statuses, outputs } = notebookCell('CMD a', 'CMD b', 'CMD c');
        cell.metadata = { hermes: { fsw: 'fprime-project' } };
        const edits = new vscode.EventEmitter<vscode.TextDocumentChangeEvent>();
        jest.spyOn(vscode.workspace, 'onDidChangeTextDocument').mockImplementation(edits.event);
        const cells = new Cells(api, [command(verified, ['a']), command(noOpString, ['b']), command(noOpString, ['c'])]);
        await expect(cells.execute(cell, execution, tokenSource().token)).rejects.toThrow('CommandComplete NOK');

        expect(statuses()).toEqual(['✓ completed · 0.0 s', '✗ failed · EXECUTION_ERROR', '○ not sent']);
        // Each status is drawn on the last character of its line
        expect(decorations().map((decoration) => decoration.range)).toEqual([0, 1, 2].map((line) => new vscode.Range(line, 4, line, 5)));
        expect(decorations()[1].hoverMessage).toEqual(new vscode.MarkdownString().appendCodeblock(commandState(failed, []).detail));
        // The cell's only output is its list of events
        expect(outputs()).toEqual(['']);
        // The run saves the statuses in one edit to the cell's metadata, which keeps the cell's target
        expect(vscode.workspace.applyEdit).toHaveBeenCalledTimes(1);
        expect(cell.metadata).toEqual({
            hermes: {
                fsw: 'fprime-project',
                statuses: [
                    { line: 0, text: 'CMD a', status: '✓ completed · 0.0 s', detail: commandState(completed, one).detail },
                    { line: 1, text: 'CMD b', status: '✗ failed · EXECUTION_ERROR', detail: commandState(failed, []).detail },
                ],
            },
        });

        // VS Code also fires this event when the cell's text has not changed, which leaves the statuses. An edit to
        // the last line leaves the saved statuses of the first two commands.
        const edit: Partial<vscode.TextDocumentChangeEvent> = { document: cell.document, contentChanges: [] };
        edits.fire(edit as vscode.TextDocumentChangeEvent);
        expect(statuses()).toHaveLength(3);
        const change = { range: new vscode.Range(2, 5, 2, 5), rangeOffset: 17, rangeLength: 0, text: 'x' };
        edits.fire({ ...edit, contentChanges: [change] } as vscode.TextDocumentChangeEvent);
        expect(statuses()).toEqual(['✓ completed · 0.0 s', '✗ failed · EXECUTION_ERROR']);

        // When VS Code restarts and opens the notebook again, the cell has a new document. Each cell language starts a
        // CommandStatuses of its own, and the cell's language draws the saved status of each command whose line is unchanged.
        const reopened = notebookCell('CMD a', 'CMD x', 'CMD c');
        reopened.cell.metadata = cell.metadata;
        new Cells(api, [], 'fprime');
        expect(reopened.setDecorations).not.toHaveBeenCalled();
        new Cells(api, []);
        expect(reopened.statuses()).toEqual(['✓ completed · 0.0 s']);
        expect(reopened.decorations()[0].hoverMessage).toEqual(new vscode.MarkdownString().appendCodeblock(commandState(completed, one).detail));
        api.dispose();
    });

    test('draws no statuses for a cell whose connection reports no state, and clears the statuses its last run saved', async () => {
        const { api, fsw } = await backend();
        // As a connection in Local or Remote mode does, this one sends the cell's commands and reports nothing
        jest.spyOn(fsw, 'sequence').mockResolvedValue(true);
        const { cell, execution, statuses } = notebookCell('CMD a');
        cell.metadata = { hermes: { fsw: 'fprime-project', statuses: [{ line: 0, text: 'CMD a', status: '✓ completed · 0.0 s', detail: '' }] } };
        await new Cells(api, [command(noOpString, ['a'])]).execute(cell, execution, tokenSource().token);
        expect(statuses()).toEqual([]);
        expect(cell.metadata).toEqual({ hermes: { fsw: 'fprime-project', statuses: [] } });
        api.dispose();
    });

    test('counts the seconds of a command in flight until the cell is stopped, and then shows ?', async () => {
        const { api, get } = await backend();
        get.mockResolvedValue(sentCommand({ Complete: 'PENDING' }));
        const { cell, execution, decorations, statuses } = notebookCell('CMD a');
        cell.metadata = { hermes: { fsw: 'fprime-project' } };
        const now = jest.spyOn(Date, 'now').mockReturnValue(0);
        const { token, cancel } = tokenSource();
        const run = new Cells(api, [command(verified, ['a'])]).execute(cell, execution, token);
        await waitFor(() => get.mock.calls.length >= 2, 1000);
        const first = statuses();
        // The cell draws the status again ten times a second
        now.mockReturnValue(1500);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const later = statuses();
        cancel();
        await expect(run).rejects.toThrow('YAMCS already sent it');
        // We check the statuses once the cell has stopped, so a failed check doesn't leave the cell polling
        expect([first, later, statuses()]).toEqual([['● Sent · 0.0 s'], ['● Sent · 1.5 s'], ['? Sent · 1.5 s']]);
        expect(cell.metadata).toMatchObject({ hermes: { statuses: [{ status: '? Sent · 1.5 s' }] } });
        // Nothing is drawn after the run has ended
        const last = decorations();
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(decorations()).toBe(last);
        api.dispose();
    });

    test('counts down the wait before a command, and shows not sent when the cell is stopped during the wait', async () => {
        const { api } = await backend();
        const { cell, execution, statuses } = notebookCell('CMD a', 'CMD b');
        cell.metadata = { hermes: { fsw: 'fprime-project' } };
        const cells = new Cells(api, [command(noOpString, ['a']), command(noOpString, ['b'])]);
        // The cell waits 12.34 s before its first command, and is stopped during the wait
        const sequence = jest.spyOn(cells, 'executeSequence').mockImplementation(async (_cell, _fsw, _seq, _token, _onState, onWait) => {
            onWait!(12340);
            expect(statuses()).toEqual(['◷ sends in 12.3 s', '○ not sent']);
            throw new Error('Cancelled');
        });
        await expect(cells.execute(cell, execution, tokenSource().token)).rejects.toThrow('Cancelled');
        expect(statuses()).toEqual(['○ not sent', '○ not sent']);

        // The cell runs again. Its first command passes after the wait, and then the cell waits before its second command.
        sequence.mockImplementation(async (_cell, _fsw, _seq, _token, onState, onWait) => {
            onWait!(12340);
            onState!({ label: 'Sent', detail: '', passed: true });
            onWait!(12340);
            expect(statuses()).toEqual(['✓ Sent · 0.0 s', '◷ sends in 12.3 s']);
            // The cell draws the countdown again ten times a second. Here the wait is over, and the command has
            // reported nothing yet.
            jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 12400);
            await new Promise((resolve) => setTimeout(resolve, 150));
            expect(statuses()).toEqual(['✓ Sent · 0.0 s', '◷ sends in 0.0 s']);
            return true;
        });
        await cells.execute(cell, execution, tokenSource().token);
        api.dispose();
    });

    const header = { sourcePath: '/home/ops/hello.txt', destinationPath: '/tmp/uplink/hello.txt', size: 10 };

    test('uplinks a file through the guest bucket, reporting the bytes YAMCS has sent, until the transfer completes', async () => {
        const { api, fsw } = await backend();
        const put = jest.spyOn(YamcsClient.prototype, 'putObject').mockResolvedValue(undefined);
        const upload = jest.spyOn(YamcsClient.prototype, 'upload').mockResolvedValue({ id: '7', state: 'RUNNING', sizeTransferred: '0' });
        jest.spyOn(YamcsClient.prototype, 'getTransfer')
            .mockResolvedValueOnce({ id: '7', state: 'RUNNING', sizeTransferred: '4' })
            .mockResolvedValueOnce({ id: '7', state: 'COMPLETED', sizeTransferred: '10' });
        const report = jest.fn();

        await fsw.uplink!(header, Readable.from([Buffer.from('hello '), Buffer.from('ops!')]), { report });
        expect(put).toHaveBeenCalledWith('user.guest', 'hello.txt', Buffer.from('hello ops!'));
        expect(upload).toHaveBeenCalledWith('fprime-project', 'user.guest', 'hello.txt', '/tmp/uplink/hello.txt');
        expect(report.mock.calls).toEqual([[0], [4], [6]]);
        api.dispose();
    });

    test('rejects an uplink with YAMCS\'s reason when the transfer fails', async () => {
        const { api, fsw } = await backend();
        jest.spyOn(YamcsClient.prototype, 'putObject').mockResolvedValue(undefined);
        jest.spyOn(YamcsClient.prototype, 'upload').mockResolvedValue({ id: '7', state: 'FAILED', failureReason: 'link down' });

        await expect(fsw.uplink!(header, Readable.from([]), { report: () => { } }))
            .rejects.toThrow('YAMCS could not uplink hello.txt: link down');
        api.dispose();
    });

    test('lists every uplink the window ran, with the error of one that failed, until they are cleared', async () => {
        const { api, fsw } = await backend();
        jest.spyOn(YamcsClient.prototype, 'putObject').mockResolvedValue(undefined);
        jest.spyOn(YamcsClient.prototype, 'upload')
            .mockResolvedValueOnce({ id: '7', state: 'COMPLETED', sizeTransferred: '10' })
            .mockResolvedValueOnce({ id: '8', state: 'FAILED', failureReason: 'link down' });
        const listed = jest.fn();
        api.onFileTransfer(listed);

        await fsw.uplink!(header, Readable.from([]), { report: () => { } });
        await expect(fsw.uplink!(header, Readable.from([]), { report: () => { } })).rejects.toThrow();
        const uplink = { fswId: 'fprime-project', ...header };
        expect(listed).toHaveBeenLastCalledWith({
            uplinkCompleted: [
                expect.objectContaining({ ...uplink, error: '' }),
                expect.objectContaining({ ...uplink, error: 'YAMCS could not uplink hello.txt: link down' }),
            ],
        });

        await api.clearUplinkTransferState();
        expect(listed).toHaveBeenLastCalledWith({ uplinkCompleted: [] });
        api.dispose();
    });

    test('cancels a stopped uplink, and lists it once YAMCS has cancelled it', async () => {
        const { api, fsw } = await backend();
        jest.spyOn(YamcsClient.prototype, 'putObject').mockResolvedValue(undefined);
        const upload = jest.spyOn(YamcsClient.prototype, 'upload').mockResolvedValue({ id: '7', state: 'RUNNING', sizeTransferred: '0' });
        const getTransfer = jest.spyOn(YamcsClient.prototype, 'getTransfer').mockResolvedValue({ id: '7', state: 'RUNNING', sizeTransferred: '4' });
        const cancelTransfer = jest.spyOn(YamcsClient.prototype, 'cancelTransfer').mockResolvedValue(undefined);
        const listed = jest.fn();
        api.onFileTransfer(listed);
        const stop = tokenSource();

        const uplink = fsw.uplink!(header, Readable.from([]), { report: () => { } }, stop.token);
        await waitFor(() => upload.mock.calls.length, 1000);
        stop.cancel();
        await expect(uplink).rejects.toThrow('Cancelled');
        expect(cancelTransfer).toHaveBeenCalledWith('fprime-project', '7');
        expect(listed).not.toHaveBeenCalled();
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();

        getTransfer.mockResolvedValue({ id: '7', state: 'FAILED', failureReason: 'cancelled', sizeTransferred: '4' });
        await waitFor(() => listed.mock.calls.length, 1000);
        expect(listed).toHaveBeenLastCalledWith({ uplinkCompleted: [expect.objectContaining({ error: 'YAMCS could not uplink hello.txt: cancelled' })] });
        api.dispose();
    });

    test('warns that a stopped uplink keeps going when YAMCS refuses to cancel it', async () => {
        const { api, fsw } = await backend();
        jest.spyOn(YamcsClient.prototype, 'putObject').mockResolvedValue(undefined);
        const upload = jest.spyOn(YamcsClient.prototype, 'upload').mockResolvedValue({ id: '7', state: 'RUNNING', sizeTransferred: '0' });
        jest.spyOn(YamcsClient.prototype, 'getTransfer').mockResolvedValue({ id: '7', state: 'RUNNING', sizeTransferred: '4' });
        jest.spyOn(YamcsClient.prototype, 'cancelTransfer').mockRejectedValue(new Error('Transfer cannot be cancelled'));
        const stop = tokenSource();

        const uplink = fsw.uplink!(header, Readable.from([]), { report: () => { } }, stop.token);
        await waitFor(() => upload.mock.calls.length, 1000);
        stop.cancel();
        await expect(uplink).rejects.toThrow('Cancelled');
        await waitFor(() => jest.mocked(vscode.window.showWarningMessage).mock.calls.length, 1000);
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("doesn't stop uploading hello.txt"));
        api.dispose();
    });
});

// Live checks against a YAMCS server running the yamcs-grpc plugin, e.g.
// YAMCS_GRPC_ADDRESS=localhost:8091 with an fprime-yamcs instance.
const address = process.env.YAMCS_GRPC_ADDRESS;
const instance = process.env.YAMCS_INSTANCE ?? 'fprime-project';

const log: Hermes.Log = {
    debug: () => { },
    info: (m) => console.log(m),
    warn: (m) => console.warn(m),
    error: (m) => console.error(m),
};

async function waitFor<T>(get: () => T | false | undefined, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (; ;) {
        const value = get();
        if (value) {
            return value;
        }
        if (Date.now() > deadline) {
            throw new Error('timed out');
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

(address ? describe : describe.skip)('YAMCS (live)', () => {
    // The fprime-yamcs packet header fields, all directly in the deployment's space system
    const headerFields = [
        'CCSDS_Packet_ID', 'CCSDS_Packet_Length', 'CCSDS_Packet_Sequence', 'DataDescType', 'FPrimeChannelId', 'FPrimeEventId',
        'FPrimeFilePacketByteOffset', 'FPrimeFilePacketChecksum', 'FPrimeFilePacketDataSize', 'FPrimeFilePacketDestinationPath',
        'FPrimeFilePacketFileSize', 'FPrimeFilePacketSeqIndex', 'FPrimeFilePacketSourcePath', 'FPrimeFilePacketType',
        'FPrimePacketId', 'FPrimeTime',
    ];

    test('lists the server\'s instances with their states', async () => {
        const client = new YamcsClient(address!);
        try {
            await client.waitForReady(5000);
            const instances = await client.listInstances();
            console.log(instances.map((i) => `${i.name} ${i.state}`).join(', '));
            expect(instances).toContainEqual(expect.objectContaining({ name: instance, state: 'RUNNING' }));
        } finally {
            client.close();
        }
    });

    test('lists every TELEMETERED parameter across pages', async () => {
        const client = new YamcsClient(address!);
        try {
            await client.waitForReady(5000);
            const names = await client.listTelemetered(instance);
            const topLevel = names.filter(inTopLevelSpaceSystem);
            console.log(`${names.length} TELEMETERED parameters in ${instance}, ${topLevel.length} in a top-level space system`);
            // YAMCS returns 100 parameters per page, so more than 100 means we read past the first page
            expect(names.length).toBeGreaterThan(100);
            expect(new Set(names).size).toBe(names.length);
            expect(topLevel.map((name) => name.substring(name.lastIndexOf('/') + 1)).sort()).toEqual([...headerFields].sort());
        } finally {
            client.close();
        }
    });

    test('parameter values reach the telemetry database', async () => {
        const api = await new YamcsBackendProvider().provideBackendApi(
            { address: address!, processor: 'realtime' },
            {} as vscode.ExtensionContext,
            log,
        );
        const subscribed = Date.now();
        const db = new TelemetryDatabase(api);
        const keyEndingWith = (suffix: string) => () => [...db.data.keys()].find((k) => k.endsWith(suffix));

        try {
            // Sent once at boot, so only the cache has it
            const versionKey = await waitFor(keyEndingWith('/version/FrameworkVersion'), 2000);
            const version = db.get(versionKey)!;

            const cpuKey = await waitFor(keyEndingWith('/systemResources/CPU'), 10000);
            await waitFor(() => db.get(cpuKey)!.time.length >= 3, 15000);
            const depthKey = await waitFor(keyEndingWith('/comQueue/comQueueDepth[1]'), 10000);
            const buffKey = await waitFor(keyEndingWith('/comQueue/buffQueueDepth[0]'), 10000);
            const headers = [...db.series.values()].filter((s) => headerFields.includes(s.name.split(/[.[]/)[0]));

            console.log(`${db.series.size} channels from ${instance}, FrameworkVersion ${version.valueStr![0]}`);

            expect(version.valueStr![0]).not.toBe('');
            expect(version.time[0]).toBeLessThan(subscribed);
            // FrameworkVersion only arrives among the cached values, which have no SCLK
            expect(version.sclk[0]).toBeNaN();
            expect(db.get(cpuKey)!.valueNum!.every(Number.isFinite)).toBe(true);
            // Every CPU value after the cached one has an SCLK
            expect(db.get(cpuKey)!.sclk.slice(1).every(Number.isFinite)).toBe(true);
            expect(db.series.get(depthKey)?.name).toBe('comQueueDepth[1]');
            expect(db.get(depthKey)!.valueNum!.every(Number.isInteger)).toBe(true);
            expect(db.get(buffKey)!.valueNum!.every(Number.isInteger)).toBe(true);
            expect(headers).toEqual([]);
            for (const data of db.data.values()) {
                expect(data.time.every((t, i) => i === 0 || data.time[i - 1] <= t)).toBe(true);
            }
        } finally {
            db.dispose();
            api.dispose();
        }
    }, 60000);

    test('includeTopLevel brings back the packet header fields', async () => {
        const api = await new YamcsBackendProvider().provideBackendApi(
            { address: address!, processor: 'realtime', includeTopLevel: true },
            {} as vscode.ExtensionContext,
            log,
        );
        const db = new TelemetryDatabase(api);
        const keyEndingWith = (suffix: string) => () => [...db.data.keys()].find((k) => k.endsWith(suffix));

        try {
            const apidKey = await waitFor(keyEndingWith('/CCSDS_Packet_ID.APID'), 10000);
            const flagsKey = await waitFor(keyEndingWith('/CCSDS_Packet_Sequence.GroupFlags'), 10000);

            expect(db.series.get(apidKey)?.name).toBe('CCSDS_Packet_ID.APID');
            expect(db.get(apidKey)!.valueNum!.every(Number.isInteger)).toBe(true);
            expect(db.get(flagsKey)!.valueStr!.every((s) => /^[A-Za-z]+$/.test(s))).toBe(true);
        } finally {
            db.dispose();
            api.dispose();
        }
    }, 30000);

    async function eventBatches() {
        const api = await new YamcsBackendProvider().provideBackendApi(
            { address: address!, processor: 'realtime' },
            {} as vscode.ExtensionContext,
            log,
        ) as Hermes.Api & YamcsEventSource;
        const batches: YamcsEvent[][] = [];
        const sub = api.onYamcsEvents((from, events) => from === instance && batches.push(events));
        return { batches, dispose: () => { sub.dispose(); api.dispose(); } };
    }

    // YamcsClient has no createEvent, so this uses its EventsApi client directly
    function raiseEvent(client: YamcsClient, message: string) {
        return new Promise<YamcsEvent>((resolve, reject) => {
            client['events'].CreateEvent({ instance, source: 'hermes test', message }, (err, res) => err ? reject(err) : resolve(res!));
        });
    }

    test('sends the newest archived events oldest first', async () => {
        const { batches, dispose } = await eventBatches();
        try {
            const archived = await waitFor(() => batches[0], 5000);
            const rows = yamcsEventRows(instance, archived, new Set());
            console.log(JSON.stringify({ archived: archived.length, oldest: rows[0], newest: rows[rows.length - 1] }, null, 2));

            expect(rows.length).toBeGreaterThan(0);
            expect(rows.every((r, i) => i === 0 || rows[i - 1].time <= r.time)).toBe(true);
        } finally {
            dispose();
        }
    }, 30000);

    // Raises one event with CreateEvent. It stays in the instance's archive.
    test('an event raised with CreateEvent arrives live', async () => {
        const { batches, dispose } = await eventBatches();
        const client = new YamcsClient(address!);
        try {
            // The first batch holds the archive, then any live events that arrived while it was being listed
            await waitFor(() => batches[0], 5000);

            // YAMCS does not acknowledge the subscription, so give it time to start
            await new Promise((resolve) => setTimeout(resolve, 1000));
            const message = `yamcs.test.ts ${Date.now()}`;
            const created = await raiseEvent(client, message);

            // Every batch after the first is live. Other sources may raise events first.
            const event = await waitFor(() => batches.slice(1).flat().find((e) => e.message === message), 10000);
            const [row] = yamcsEventRows(instance, [event], new Set());
            console.log(JSON.stringify(row, null, 2));

            expect(event).toMatchObject({ source: created.source, seqNumber: created.seqNumber });
            expect(row).toMatchObject({ source: instance, component: 'hermes test', severity: 'INFO', message });
        } finally {
            client.close();
            dispose();
        }
    }, 30000);

    // Raises one event with CreateEvent. It stays in the instance's archive.
    test('an event raised while the archive is being listed shows once', async () => {
        const client = new YamcsClient(address!);
        const message = `yamcs.test.ts listing ${Date.now()}`;
        // The backend subscribes before it lists the archive. We raise the event in between, so YAMCS
        // sends it live and also returns it in the listing.
        const listEvents = YamcsClient.prototype.listEvents;
        jest.spyOn(YamcsClient.prototype, 'listEvents').mockImplementation(async function (this: YamcsClient, inst, limit) {
            if (inst === instance) {
                // YAMCS does not acknowledge the subscription, so give it time to start
                await new Promise((resolve) => setTimeout(resolve, 1000));
                await raiseEvent(client, message);
            }
            return listEvents.call(this, inst, limit);
        });
        const { batches, dispose } = await eventBatches();
        try {
            const copies = () => batches.flat().filter((e) => e.message === message);
            await waitFor(() => copies().length >= 2, 10000);
            const rows = yamcsEventRows(instance, batches.flat(), new Set()).filter((r) => r.message === message);

            expect(copies()).toHaveLength(2);
            expect(rows).toHaveLength(1);
        } finally {
            client.close();
            dispose();
        }
    }, 30000);

    test('lists the commands that can be issued, with the commands they build on', async () => {
        const client = new YamcsClient(address!);
        try {
            await client.waitForReady(5000);
            const commands = await client.listCommands(instance);
            console.log(`${commands.length} commands in ${instance}`);
            const noOp = commands.filter((c) => c.qualifiedName?.endsWith('/CdhCore/cmdDisp/CMD_NO_OP_STRING'));
            expect(noOp).toHaveLength(1);
            // fprime-yamcs builds every command on two abstract ones
            expect(noOp[0].baseCommand?.name).toBe('FPrimeCommand');
            expect(noOp[0].baseCommand?.baseCommand?.name).toBe('CCSDSPacket');
            expect(commands.filter((c) => c.abstract)).toEqual([]);
        } finally {
            client.close();
        }
    });

    // Sends one CMD_NO_OP_STRING to the flight software. It stays in the instance's command history.
    test('a command from the YAMCS dictionary reaches YAMCS and gets sent', async () => {
        const issue = jest.spyOn(YamcsClient.prototype, 'issueCommand');
        const api = await new YamcsBackendProvider().provideBackendApi(
            { address: address!, processor: 'realtime' },
            {} as vscode.ExtensionContext,
            log,
        );
        const client = new YamcsClient(address!);
        const text = `hermes live test ${Date.now()}`;
        try {
            const fsw = await api.getFsw(instance);
            const commands = Dictionary.fromProto(await api.getDictionary(fsw.dictionary!)).get('');
            const def = [...commands.getCommands()].find((c) => c.mnemonic === 'CMD_NO_OP_STRING')!;
            expect(def.arguments.map((a) => a.name)).toEqual(['arg1']);
            expect(await fsw.sequence!({ language: 'yamcs', commands: [{ def, args: [text] }] })).toBe(true);

            // fsw.sequence does not return the id YAMCS gave the command, so we read it from the spy on issueCommand
            const id = await issue.mock.results[0].value as string;
            const entry = await client.getCommand(instance, id);
            expect(entry.assignments?.find((a) => a.name === 'arg1')?.value?.stringValue).toBe(text);
        } finally {
            client.close();
            api.dispose();
        }
    });

    test('YAMCS refuses a bad argument before sending anything', async () => {
        const api = await new YamcsBackendProvider().provideBackendApi(
            { address: address!, processor: 'realtime' },
            {} as vscode.ExtensionContext,
            log,
        );
        try {
            const fsw = await api.getFsw(instance);
            const commands = Dictionary.fromProto(await api.getDictionary(fsw.dictionary!)).get('');
            const def = [...commands.getCommands()].find((c) => c.mnemonic === 'CMD_NO_OP_STRING')!;
            // CMD_NO_OP_STRING's argument holds at most 40 bytes. YAMCS refuses a longer one when it
            // encodes the command, or earlier, when it checks the argument, if the XTCE gives the limit.
            await expect(fsw.sequence!({ language: 'yamcs', commands: [{ def, args: ['x'.repeat(100)] }] })).rejects.toThrow(/String size|maximum length/);
        } finally {
            api.dispose();
        }
    });
});
