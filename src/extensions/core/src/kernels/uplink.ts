import * as vscode from 'vscode';
import * as fs from 'fs';
import { stat as fsStat } from 'fs/promises';

import { NotebookLanguageProvider } from '@gov.nasa.jpl.hermes/vscode';
import { Api, Fsw } from '@gov.nasa.jpl.hermes/api';
import { eventToDisplayEvent } from '@gov.nasa.jpl.hermes/types/src/conversion';
import path from 'path';

interface UplinkRequest {
    fsw: Fsw;
    srcPath: string;
    dstPath: string;
}

export class UplinkLanguageProvider implements NotebookLanguageProvider {
    name = 'uplink';
    tooltip = 'Uplink Files';
    language = 'uplink';

    constructor(readonly api: Api) { }

    async execute(
        code: vscode.NotebookCell,
        execution: vscode.NotebookCellExecution,
        token: vscode.CancellationToken
    ): Promise<boolean> {
        const uplinkRequests: UplinkRequest[] = [];
        const fsws = await this.api.allFsw(token);

        for (let lineNo = 0; lineNo < code.document.lineCount; lineNo++) {
            // We ignore everything after '@', which the uplink language uses for comments
            const text = code.document.lineAt(lineNo).text.split('@')[0];

            try {
                const spl = text.trim().split(/[\s]+/);
                if (spl[0] === '') {
                    continue;
                }

                if (spl.length !== 3) {
                    throw new Error("Line must be in the form: [FSW] [SRC] [DEST]");
                }

                const fsw = fsws.find(v => v.id === spl[0]);
                if (!fsw) {
                    throw new Error(`FSW '${spl[0]}' not connected`);
                } else if (!fsw.uplink) {
                    throw new Error(`FSW '${spl[0]}' does not support uplink`);
                }

                let srcPath: vscode.Uri;
                if (path.isAbsolute(spl[1])) {
                    srcPath = vscode.Uri.file(spl[1]);
                } else {
                    srcPath = vscode.Uri.joinPath(
                        vscode.workspace.workspaceFolders?.[0].uri ?? vscode.Uri.file('/'),
                        spl[1],
                    );
                }

                uplinkRequests.push({
                    fsw,
                    srcPath: srcPath.fsPath,
                    dstPath: spl[2],
                });
            } catch (err) {
                throw new Error(`Invalid command on line ${lineNo + 1}: ${err}`, { cause: err });
            }
        }

        const out = new vscode.NotebookCellOutput([
            vscode.NotebookCellOutputItem.text('', 'hermes.notebook/evr')
        ]);

        execution.appendOutput(out);

        const evrs: string[] = [];
        const evrDisp = this.api.onEvent((evr) => {
            evrs.push(JSON.stringify(eventToDisplayEvent(evr)));
            execution.replaceOutputItems(
                vscode.NotebookCellOutputItem.text(evrs.join('\n'), 'hermes.notebook/evr'),
                out
            );
        });

        try {
            for (const upl of uplinkRequests) {
                let size: number;
                try {
                    size = (await fsStat(upl.srcPath)).size;
                } catch (err) {
                    throw new Error(`failed to stat file '${upl.srcPath}': ${err}`, { cause: err });
                }

                try {
                    await vscode.window.withProgress({
                        location: vscode.ProgressLocation.Notification,
                    }, async (progress) => {
                        await upl.fsw.uplink!({
                            sourcePath: upl.srcPath,
                            destinationPath: upl.dstPath,
                            size,
                        }, fs.createReadStream(upl.srcPath), {
                            report: (value) => {
                                progress.report({
                                    message: `Uplinking ${upl.srcPath} to ${upl.dstPath}`,
                                    // uplink reports bytes, and a notification counts to 100
                                    increment: value / size * 100
                                });
                            }
                        }, token);
                    });
                } catch (err) {
                    // When the cell was stopped, we show its Cancelled error alone, as YAMCS cells do
                    if (token.isCancellationRequested) {
                        throw err;
                    }
                    throw new Error(`failed to uplink '${upl.srcPath}': ${err}`, { cause: err });
                }
            }
        }
        finally {
            evrDisp.dispose();
        }

        return true;
    }
}
