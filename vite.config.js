import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({

  base: './',
  publicDir: false,
  plugins: [{
    name:'expenses-hosted-assets',
    generateBundle() {
      const add = name => this.emitFile({type:'asset',fileName:name,source:readFileSync(join('public',name))});
      for (const name of ['manifest.webmanifest','favicon.ico']) add(name);
      for (const folder of ['legal','icons']) for (const name of readdirSync(join('public',folder))) add(folder+'/'+name);
    },
  }],

  build: { rollupOptions:{input:['index.html','native.html']},target: 'es2022', cssTarget: 'safari15' },
  test: {
    environment: 'jsdom', globals:false, setupFiles:['./tests/setup.js'],
    include: ['tests/**/*.test.js'],
  },
});
