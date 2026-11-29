import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';

const toolVersion = execFileSync('wasm-bindgen', ['--version'], {encoding:'utf8'}).trim();
if (toolVersion !== 'wasm-bindgen 0.2.129') throw Error('Install wasm-bindgen-cli 0.2.129.');
const target = resolve('craft/target');
execFileSync('cargo', ['build', '--locked', '--manifest-path', 'craft/Cargo.toml', '--release',
  '--target-dir', target, '--target', 'wasm32-unknown-unknown'], {stdio:'inherit'});
mkdirSync('webos/wasm', {recursive:true});
execFileSync('wasm-bindgen', [target+'/wasm32-unknown-unknown/release/webos_expenses.wasm',
  '--target', 'web', '--out-dir', 'webos/wasm', '--no-typescript'], {stdio:'inherit'});
