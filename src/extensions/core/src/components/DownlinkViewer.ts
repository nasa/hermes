import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';

import { Dictionary } from '@gov.nasa.jpl.hermes/types';

import { VscodeApi } from '../api';
import { Yamcs } from '../api/Yamcs';
import prettyBytes from './prettyBytes';

// fprime-yamcs puts each file the flight software downlinks in its instance's bucket. The first instance's bucket is
// fprimeFilesIn, and each instance added with --yamcs-instance gets fprimeFilesIn-NAME.
const DOWNLINK_BUCKET = 'fprimeFilesIn';

// A file in a downlink bucket. Its name is the destination the flight software gave it, like ./DpCat/Dp_0001.fdp
interface DownlinkFile {
    bucket: string;
    name: string;
    size: number;
}

// A bucket name, or a file in that bucket
type Entry = string | DownlinkFile;

// We show names without the './' that F Prime data products start with
function label(name: string): string {
    return name.replace(/^\.\//, '');
}

function showError(action: string) {
    return (err: unknown) => vscode.window.showErrorMessage(`Failed to ${action}: ${err instanceof Error ? err.message : err}`);
}

/**
 * Lists the files the flight software has downlinked, from YAMCS's buckets, while Hermes is in YAMCS mode
 */
export class DownlinkProvider implements vscode.TreeDataProvider<Entry>, vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeTreeData = this.changed.event;

    private readonly subscriptions: vscode.Disposable[];

    constructor(private readonly api: VscodeApi) {
        this.subscriptions = [
            this.changed,
            vscode.window.registerTreeDataProvider('hermes.downlink', this),
            vscode.commands.registerCommand('hermes.downlink.refresh', () => this.refresh()),
            vscode.commands.registerCommand('hermes.downlink.request', () => this.request().catch(showError('request downlink'))),
            vscode.commands.registerCommand('hermes.downlink.open', (file: DownlinkFile) => this.open(file).catch(showError('download file'))),
            vscode.commands.registerCommand('hermes.downlink.save', (file: DownlinkFile) => this.save(file).catch(showError('download file'))),
        ];
    }

    refresh() {
        this.changed.fire();
    }

    private get client() {
        return this.api.currentApi instanceof Yamcs ? this.api.currentApi.client : undefined;
    }

    async getChildren(entry?: Entry): Promise<Entry[]> {
        const client = this.client;
        if (!client) {
            return [];
        }

        if (entry === undefined) {
            return (await client.listBuckets()).filter((name) => name.startsWith(DOWNLINK_BUCKET));
        }

        const bucket = entry as string;
        return (await client.listObjects(bucket)).map((o) => ({ bucket, name: o.name!, size: Number(o.size) }));
    }

    getTreeItem(entry: Entry): vscode.TreeItem {
        if (typeof entry === 'string') {
            const item = new vscode.TreeItem(entry, vscode.TreeItemCollapsibleState.Expanded);
            item.iconPath = new vscode.ThemeIcon('archive');
            return item;
        }

        const item = new vscode.TreeItem(label(entry.name));
        item.description = prettyBytes(entry.size);
        item.tooltip = entry.name;
        item.iconPath = vscode.ThemeIcon.File;
        item.contextValue = 'hermes.downlink.file';
        item.command = { command: 'hermes.downlink.open', title: 'Open File', arguments: [entry] };
        return item;
    }

    // We write the file to the extension's storage and open that copy
    private async open(file: DownlinkFile) {
        const uri = vscode.Uri.joinPath(this.api.context.globalStorageUri, 'downlink', file.bucket, path.posix.basename(file.name));
        await this.download(file, uri);
        await vscode.commands.executeCommand('vscode.open', uri);
    }

    private async save(file: DownlinkFile) {
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
        const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(folder, path.posix.basename(file.name)) });
        if (uri) {
            await this.download(file, uri);
        }
    }

    // We send the instance's F Prime SendFile command the way a cell does, which waits until the flight software has
    // sent the whole file
    private async request() {
        const fsws = await this.api.allFsw();
        const fsw = fsws.length === 1 ? fsws[0] : (await vscode.window.showQuickPick(fsws.map((f) => ({ label: f.id, fsw: f }))))?.fsw;
        if (!fsw) {
            return;
        }
        const dictionary = Dictionary.fromProto(await this.api.getDictionary(fsw.dictionary!));
        const def = [...dictionary.get('').getCommands()].find((c) => c.mnemonic === 'SendFile');
        if (!def) {
            throw new Error(`${fsw.id} has no SendFile command`);
        }

        const source = await vscode.window.showInputBox({ title: `File on ${fsw.id}'s spacecraft to downlink` });
        const destination = source && await vscode.window.showInputBox({ title: 'Name to downlink it as', value: path.posix.basename(source) });
        if (destination) {
            await vscode.window.withProgress({ location: { viewId: 'hermes.downlink' } }, () => fsw.command!({ def, args: [source, destination] }));
            this.refresh();
        }
    }

    private async download(file: DownlinkFile, uri: vscode.Uri) {
        await vscode.workspace.fs.writeFile(uri, await this.client!.getObject(file.bucket, file.name));
    }

    dispose() {
        for (const s of this.subscriptions) {
            s.dispose();
        }
    }
}
