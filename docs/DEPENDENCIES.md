# Inventario delle dipendenze

> File generato da `node scripts/licenses.mjs` a partire da `package-lock.json`. Non modificarlo a mano.
> In CI `node scripts/licenses.mjs --check` fallisce se è disallineato o se compare una licenza non ammessa.

Runtime: Node.js >=26.0.0 (vedi `.node-version`). Il codice originale di StreamForge è distribuito con licenza MIT (`LICENSE`); queste dipendenze mantengono le proprie licenze.

## Riepilogo

| | Pacchetti | Licenze |
|---|---|---|
| Distribuite (immagine Docker, bundle di dashboard e overlay) | 131 | MIT 98, ISC 16, OFL-1.1 6, BlueOak-1.0.0 6, BSD-3-Clause 5 |
| Solo sviluppo e build | 271 | MIT 215, Apache-2.0 23, MPL-2.0 12, ISC 9, BSD-2-Clause 6, BSD-3-Clause 3, 0BSD 2, BlueOak-1.0.0 1 |

Licenze ammesse per le dipendenze distribuite: MIT, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, 0BSD, BlueOak-1.0.0, OFL-1.1. Nessuna dipendenza distribuita è copyleft. Licenze MPL-2.0 solo tra gli strumenti di build, che non finiscono nell'immagine né nei bundle: lightningcss, lightningcss-android-arm64, lightningcss-darwin-arm64, lightningcss-darwin-x64, lightningcss-freebsd-x64, lightningcss-linux-arm-gnueabihf, lightningcss-linux-arm64-gnu, lightningcss-linux-arm64-musl, lightningcss-linux-x64-gnu, lightningcss-linux-x64-musl, lightningcss-win32-arm64-msvc, lightningcss-win32-x64-msvc.

## Componenti che non vengono da npm

| Componente | Licenza | Dove |
|---|---|---|
| Node.js (runtime nell'immagine `node:26-alpine`) | MIT, più le licenze delle librerie incluse (OpenSSL Apache-2.0, SQLite di pubblico dominio, …): file `LICENSE` di Node nell'immagine | Immagine Docker |
| Alpine Linux (base dell'immagine) | Licenze dei singoli pacchetti (musl MIT, BusyBox GPL-2.0, …), distribuiti come immagine ufficiale non modificata | Immagine Docker |
| twitch-first-chat | MIT, `third_party/twitch-first-chat/LICENSE` | Nessun file copiato finora: solo schemi (`docs/REUSE_LOG.md`) |

## Dipendenze distribuite

| Pacchetto | Versione | Licenza | Note |
|---|---|---|---|
| @elgato/schemas | 0.6.0 | MIT | |
| @elgato/streamdeck | 3.0.7 | MIT | |
| @elgato/utils | 0.7.1 | MIT | |
| @fastify/accept-negotiator | 2.1.2 | MIT | |
| @fastify/ajv-compiler | 4.0.8 | MIT | |
| @fastify/cookie | 11.1.5 | MIT | |
| @fastify/deepmerge | 3.2.4 | MIT | |
| @fastify/error | 4.3.0 | MIT | |
| @fastify/fast-json-stringify-compiler | 5.2.0 | MIT | |
| @fastify/forwarded | 3.1.2 | MIT | |
| @fastify/helmet | 13.2.0 | MIT | |
| @fastify/merge-json-schemas | 0.2.2 | MIT | |
| @fastify/proxy-addr | 5.1.3 | MIT | |
| @fastify/rate-limit | 11.3.0 | MIT | |
| @fastify/send | 4.2.1 | MIT | |
| @fastify/static | 11.0.0 | MIT | |
| @fastify/type-provider-typebox | 6.3.0 | MIT | |
| @fastify/websocket | 11.3.7 | MIT | |
| @fontsource-variable/inter | 5.3.0 | OFL-1.1 | |
| @fontsource-variable/jetbrains-mono | 5.3.0 | OFL-1.1 | |
| @fontsource-variable/orbitron | 5.3.0 | OFL-1.1 | |
| @fontsource-variable/playfair-display | 5.3.0 | OFL-1.1 | |
| @fontsource-variable/space-grotesk | 5.3.0 | OFL-1.1 | |
| @fontsource/press-start-2p | 5.3.0 | OFL-1.1 | |
| @isaacs/nonrecursive-glob-match | 1.1.0 | BlueOak-1.0.0 | |
| @jitl/quickjs-ffi-types | 0.32.0 | MIT | |
| @jitl/quickjs-wasmfile-release-sync | 0.32.0 | MIT | |
| @lukeed/ms | 2.0.2 | MIT | |
| @pinojs/redact | 0.4.0 | MIT | |
| @streamdeck/core | 0.1.1 | MIT | |
| @tanstack/query-core | 5.108.4 | MIT | |
| @tanstack/react-query | 5.108.4 | MIT | |
| @types/d3-color | 3.1.3 | MIT | |
| @types/d3-drag | 3.0.7 | MIT | |
| @types/d3-interpolate | 3.0.4 | MIT | |
| @types/d3-selection | 3.0.13 | MIT | |
| @types/d3-transition | 3.0.9 | MIT | |
| @types/d3-zoom | 3.0.9 | MIT | |
| @types/react | 19.3.3 | MIT | facoltativa (binario per piattaforma) |
| @types/react-dom | 19.3.0 | MIT | facoltativa (binario per piattaforma) |
| @xyflow/react | 13.0.3 | MIT | |
| @xyflow/system | 1.0.1 | MIT | |
| abstract-logging | 2.0.1 | MIT | |
| ajv | 8.20.0 | MIT | |
| ajv-formats | 3.0.1 | MIT | |
| atomic-sleep | 1.0.0 | MIT | |
| avvio | 9.3.1 | MIT | |
| balanced-match | 4.0.4 | MIT | |
| brace-expansion | 5.1.0 | MIT | |
| classcat | 5.0.5 | MIT | |
| content-disposition | 3.1.0 | MIT | |
| cookie | 2.0.2 | MIT | |
| csstype | 3.2.4 | MIT | facoltativa (binario per piattaforma) |
| d3-color | 3.1.1 | ISC | |
| d3-dispatch | 3.0.2 | ISC | |
| d3-drag | 3.0.1 | ISC | |
| d3-ease | 3.0.2 | BSD-3-Clause | |
| d3-interpolate | 3.0.2 | ISC | |
| d3-selection | 3.0.1 | ISC | |
| d3-timer | 3.0.2 | ISC | |
| d3-transition | 3.0.2 | ISC | |
| d3-zoom | 3.0.1 | ISC | |
| depd | 2.0.0 | MIT | |
| dequal | 2.0.3 | MIT | |
| duplexify | 4.1.3 | MIT | |
| end-of-stream | 1.4.5 | MIT | |
| escape-html | 1.0.3 | MIT | |
| fast-decode-uri-component | 1.0.1 | MIT | |
| fast-deep-equal | 3.1.3 | MIT | |
| fast-json-stringify | 7.3.10 | MIT | |
| fast-querystring | 1.1.2 | MIT | |
| fast-uri | 3.1.9 | BSD-3-Clause | |
| fast-uri | 4.2.4 | BSD-3-Clause | |
| fastify | 5.12.8 | MIT | |
| fastify-plugin | 6.0.1 | MIT | |
| fastq | 1.20.3 | ISC | |
| find-my-way | 9.10.2 | MIT | |
| glob | 14.0.6 | BlueOak-1.0.0 | |
| helmet | 8.3.0 | MIT | |
| http-errors | 2.0.1 | MIT | |
| inherits | 2.0.4 | ISC | |
| ip-address | 10.7.7 | MIT | |
| ipaddr.js | 2.5.0 | MIT | |
| json-schema-ref-resolver | 3.0.1 | MIT | |
| json-schema-traverse | 1.0.0 | MIT | |
| light-my-request | 6.8.1 | BSD-3-Clause | |
| lru-cache | 11.5.3 | BlueOak-1.0.0 | |
| lucide-react | 1.83.0 | ISC | |
| mime | 3.0.0 | MIT | |
| minimatch | 11.0.9 | BlueOak-1.0.0 | |
| minipass | 7.1.3 | BlueOak-1.0.0 | |
| on-exit-leak-free | 2.1.2 | MIT | |
| once | 1.4.0 | ISC | |
| path-scurry | 3.0.0 | BlueOak-1.0.0 | |
| pino | 10.4.0 | MIT | |
| pino-abstract-transport | 3.0.0 | MIT | |
| pino-std-serializers | 7.1.0 | MIT | |
| process-warning | 5.1.1 | MIT | |
| quick-format-unescaped | 4.0.4 | MIT | |
| quickjs-emscripten-core | 0.32.0 | MIT | |
| react | 19.3.1 | MIT | |
| react-compiler-runtime | 1.0.0 | MIT | |
| react-dom | 19.3.1 | MIT | |
| readable-stream | 3.6.2 | MIT | |
| real-require | 1.0.0 | MIT | |
| require-from-string | 2.0.2 | MIT | |
| ret | 0.5.1 | MIT | |
| reusify | 1.1.0 | MIT | |
| rfdc | 1.4.1 | MIT | |
| safe-buffer | 5.2.1 | MIT | |
| safe-regex2 | 5.1.2 | MIT | |
| safe-stable-stringify | 2.5.0 | MIT | |
| scheduler | 0.28.0 | MIT | |
| secure-json-parse | 4.1.1 | BSD-3-Clause | |
| semver | 7.8.6 | ISC | |
| set-cookie-parser | 3.2.3 | MIT | |
| setprototypeof | 1.2.0 | ISC | |
| sonic-boom | 4.2.1 | MIT | |
| split2 | 4.2.0 | ISC | |
| statuses | 2.0.2 | MIT | |
| stream-shift | 1.0.3 | MIT | |
| string_decoder | 1.4.0 | MIT | |
| thread-stream | 4.2.1 | MIT | |
| toad-cache | 3.7.4 | MIT | |
| toidentifier | 1.0.1 | MIT | |
| typebox | 1.4.7 | MIT | |
| util-deprecate | 1.0.2 | MIT | |
| wrappy | 1.0.2 | ISC | |
| ws | 8.23.1 | MIT | |
| zod | 4.6.7 | MIT | |
| zustand | 5.1.0 | MIT | |

## Dipendenze di sviluppo e build

| Pacchetto | Versione | Licenza | Note |
|---|---|---|---|
| @cacheable/memory | 2.2.0 | MIT | |
| @cacheable/utils | 2.5.0 | MIT | |
| @elgato/cli | 1.10.6 | MIT | |
| @emnapi/core | 1.11.3 | MIT | facoltativa (binario per piattaforma) |
| @emnapi/runtime | 1.11.3 | MIT | facoltativa (binario per piattaforma) |
| @emnapi/wasi-threads | 1.2.3 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/aix-ppc64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/android-arm | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/android-arm64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/android-x64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/darwin-arm64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/darwin-x64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/freebsd-arm64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/freebsd-x64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/linux-arm | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/linux-arm64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/linux-ia32 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/linux-loong64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/linux-mips64el | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/linux-ppc64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/linux-riscv64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/linux-s390x | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/linux-x64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/netbsd-arm64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/netbsd-x64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/openbsd-arm64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/openbsd-x64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/openharmony-arm64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/sunos-x64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/win32-arm64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/win32-ia32 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @esbuild/win32-x64 | 0.28.2 | MIT | facoltativa (binario per piattaforma) |
| @eslint-community/eslint-utils | 4.10.1 | MIT | |
| @eslint-community/regexpp | 4.12.4 | MIT | |
| @eslint/config-array | 0.23.7 | Apache-2.0 | |
| @eslint/config-helpers | 0.7.0 | Apache-2.0 | |
| @eslint/core | 1.2.1 | Apache-2.0 | |
| @eslint/js | 10.0.1 | MIT | |
| @eslint/object-schema | 3.0.5 | Apache-2.0 | |
| @eslint/plugin-kit | 0.7.3 | Apache-2.0 | |
| @humanfs/core | 0.19.2 | Apache-2.0 | |
| @humanfs/node | 0.16.8 | Apache-2.0 | |
| @humanfs/types | 0.15.0 | Apache-2.0 | |
| @humanwhocodes/module-importer | 1.0.1 | Apache-2.0 | |
| @humanwhocodes/momoa | 3.3.15 | Apache-2.0 | |
| @humanwhocodes/retry | 0.4.3 | Apache-2.0 | |
| @inquirer/ansi | 1.0.2 | MIT | |
| @inquirer/checkbox | 4.3.2 | MIT | |
| @inquirer/confirm | 5.1.21 | MIT | |
| @inquirer/core | 10.3.2 | MIT | |
| @inquirer/editor | 4.2.23 | MIT | |
| @inquirer/expand | 4.0.23 | MIT | |
| @inquirer/external-editor | 1.0.3 | MIT | |
| @inquirer/figures | 1.0.15 | MIT | |
| @inquirer/input | 4.3.1 | MIT | |
| @inquirer/number | 3.0.23 | MIT | |
| @inquirer/password | 4.0.23 | MIT | |
| @inquirer/prompts | 7.10.1 | MIT | |
| @inquirer/rawlist | 4.1.11 | MIT | |
| @inquirer/search | 3.2.2 | MIT | |
| @inquirer/select | 4.4.2 | MIT | |
| @inquirer/type | 3.0.10 | MIT | |
| @jridgewell/gen-mapping | 0.3.13 | MIT | |
| @jridgewell/remapping | 2.3.5 | MIT | |
| @jridgewell/resolve-uri | 3.1.3 | MIT | |
| @jridgewell/sourcemap-codec | 1.6.0 | MIT | |
| @jridgewell/trace-mapping | 0.3.31 | MIT | |
| @keyv/bigmap | 1.3.1 | MIT | |
| @keyv/serialize | 1.1.1 | MIT | |
| @napi-rs/wasm-runtime | 1.2.2 | MIT | facoltativa (binario per piattaforma) |
| @oxc-project/types | 0.160.0 | MIT | |
| @playwright/test | 1.65.1 | Apache-2.0 | |
| @rolldown/binding-android-arm-eabi | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-android-arm64 | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-darwin-arm64 | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-darwin-x64 | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-freebsd-x64 | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-linux-arm-gnueabihf | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-linux-arm64-gnu | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-linux-arm64-musl | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-linux-ppc64-gnu | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-linux-s390x-gnu | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-linux-x64-gnu | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-linux-x64-musl | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-openharmony-arm64 | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-wasm32-wasi | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-win32-arm64-msvc | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/binding-win32-x64-msvc | 1.3.4 | MIT | facoltativa (binario per piattaforma) |
| @rolldown/pluginutils | 1.1.1 | MIT | |
| @tailwindcss/node | 4.3.5 | MIT | |
| @tailwindcss/oxide | 4.3.5 | MIT | |
| @tailwindcss/oxide-android-arm64 | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-darwin-arm64 | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-darwin-x64 | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-freebsd-x64 | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-linux-arm-gnueabihf | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-linux-arm64-gnu | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-linux-arm64-musl | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-linux-x64-gnu | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-linux-x64-musl | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-wasm32-wasi | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-win32-arm64-msvc | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/oxide-win32-x64-msvc | 4.3.5 | MIT | facoltativa (binario per piattaforma) |
| @tailwindcss/vite | 4.3.5 | MIT | |
| @tybys/wasm-util | 0.10.3 | MIT | facoltativa (binario per piattaforma) |
| @types/chai | 5.2.3 | MIT | |
| @types/deep-eql | 4.0.2 | MIT | |
| @types/esrecurse | 4.3.1 | MIT | |
| @types/estree | 1.0.11 | MIT | |
| @types/json-schema | 7.0.15 | MIT | |
| @types/node | 26.6.11 | MIT | |
| @types/ws | 8.18.2 | MIT | |
| @typescript-eslint/eslint-plugin | 8.74.0 | MIT | |
| @typescript-eslint/parser | 8.74.0 | MIT | |
| @typescript-eslint/project-service | 8.74.0 | MIT | |
| @typescript-eslint/scope-manager | 8.74.0 | MIT | |
| @typescript-eslint/tsconfig-utils | 8.74.0 | MIT | |
| @typescript-eslint/type-utils | 8.74.0 | MIT | |
| @typescript-eslint/types | 8.74.0 | MIT | |
| @typescript-eslint/typescript-estree | 8.74.0 | MIT | |
| @typescript-eslint/utils | 8.74.0 | MIT | |
| @typescript-eslint/visitor-keys | 8.74.0 | MIT | |
| @vitejs/plugin-react | 6.3.0 | MIT | |
| @vitest/mocker | 5.1.2 | MIT | |
| @vitest/spy | 5.1.2 | MIT | |
| @zip.js/zip.js | 2.25.1 | BSD-3-Clause | |
| acorn | 8.19.0 | MIT | |
| acorn-jsx | 5.3.2 | MIT | |
| ajv | 6.15.0 | MIT | |
| ansi-regex | 5.0.1 | MIT | |
| ansi-styles | 4.3.0 | MIT | |
| assertion-error | 2.0.1 | MIT | |
| async | 3.2.6 | MIT | |
| balanced-match | 1.0.2 | MIT | |
| brace-expansion | 2.1.8 | MIT | |
| cacheable | 2.5.0 | MIT | |
| chai | 6.3.0 | MIT | |
| chalk | 4.1.2 | MIT | |
| chalk | 5.6.2 | MIT | |
| chardet | 2.2.0 | MIT | |
| cli-width | 4.1.0 | ISC | |
| color-convert | 2.0.1 | MIT | |
| color-name | 1.1.4 | MIT | |
| commander | 12.1.0 | MIT | |
| commander | 13.1.0 | MIT | |
| cross-spawn | 7.1.2 | MIT | |
| debug | 4.4.3 | MIT | |
| deep-is | 0.1.4 | MIT | |
| detect-libc | 2.1.2 | Apache-2.0 | |
| ejs | 3.1.10 | Apache-2.0 | |
| emoji-regex | 8.0.0 | MIT | |
| enhanced-resolve | 5.27.0 | MIT | |
| es-module-lexer | 2.3.2 | MIT | |
| esbuild | 0.28.2 | MIT | |
| escape-string-regexp | 4.0.0 | MIT | |
| eslint | 10.16.0 | MIT | |
| eslint-scope | 9.1.2 | BSD-2-Clause | |
| eslint-visitor-keys | 3.4.3 | Apache-2.0 | |
| eslint-visitor-keys | 5.0.1 | Apache-2.0 | |
| espree | 11.2.0 | BSD-2-Clause | |
| esquery | 1.7.0 | BSD-3-Clause | |
| esrecurse | 4.3.0 | BSD-2-Clause | |
| estraverse | 5.3.0 | BSD-2-Clause | |
| estree-walker | 3.0.3 | MIT | |
| esutils | 2.0.3 | BSD-2-Clause | |
| expect-type | 1.4.0 | Apache-2.0 | |
| fast-json-stable-stringify | 2.1.0 | MIT | |
| fast-levenshtein | 2.0.6 | MIT | |
| fdir | 6.5.0 | MIT | |
| file-entry-cache | 11.1.5 | MIT | |
| filelist | 1.0.6 | Apache-2.0 | |
| find-process | 1.4.11 | MIT | |
| find-up | 5.0.0 | MIT | |
| flat-cache | 6.1.23 | MIT | |
| flatted | 3.4.4 | ISC | |
| fsevents | 2.3.3 | MIT | facoltativa (binario per piattaforma) |
| glob-parent | 6.0.2 | ISC | |
| graceful-fs | 4.2.12 | BlueOak-1.0.0 | |
| has-flag | 4.0.0 | MIT | |
| hashery | 1.5.1 | MIT | |
| hookified | 1.15.1 | MIT | |
| hookified | 2.2.0 | MIT | |
| iconv-lite | 0.7.3 | MIT | |
| ignore | 5.3.2 | MIT | |
| ignore | 7.0.17 | MIT | |
| imurmurhash | 0.1.4 | MIT | |
| inquirer | 12.11.1 | MIT | |
| is-extglob | 2.1.1 | MIT | |
| is-fullwidth-code-point | 3.0.0 | MIT | |
| is-glob | 4.0.3 | MIT | |
| is-interactive | 2.0.0 | MIT | |
| is-unicode-supported | 2.1.0 | MIT | |
| isexe | 2.0.0 | ISC | |
| jake | 10.9.4 | Apache-2.0 | |
| jiti | 2.7.0 | MIT | |
| json-schema-traverse | 0.4.1 | MIT | |
| json-stable-stringify-without-jsonify | 1.0.1 | MIT | |
| keyv | 5.6.0 | MIT | |
| levn | 0.4.1 | MIT | |
| lightningcss | 1.33.0 | MPL-2.0 | |
| lightningcss-android-arm64 | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-darwin-arm64 | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-darwin-x64 | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-freebsd-x64 | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-linux-arm-gnueabihf | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-linux-arm64-gnu | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-linux-arm64-musl | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-linux-x64-gnu | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-linux-x64-musl | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-win32-arm64-msvc | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| lightningcss-win32-x64-msvc | 1.33.0 | MPL-2.0 | facoltativa (binario per piattaforma) |
| locate-path | 6.0.0 | MIT | |
| lodash | 4.18.1 | MIT | |
| log-symbols | 7.0.1 | MIT | |
| loglevel | 1.9.2 | MIT | |
| magic-string | 1.4.5 | MIT | |
| minimatch | 5.1.9 | ISC | |
| ms | 2.1.3 | MIT | |
| mute-stream | 2.0.0 | ISC | |
| nanoid | 3.3.20 | MIT | |
| napi-windows-process-start-time | 0.1.0 | MIT | facoltativa (binario per piattaforma) |
| natural-compare | 1.4.0 | MIT | |
| obug | 3.0.0 | MIT | |
| optionator | 0.9.4 | MIT | |
| p-limit | 3.1.0 | MIT | |
| p-locate | 5.0.0 | MIT | |
| path-exists | 4.0.0 | MIT | |
| path-key | 3.1.1 | MIT | |
| picocolors | 1.1.1 | ISC | |
| picomatch | 4.0.7 | MIT | |
| playwright | 1.65.1 | Apache-2.0 | |
| playwright-core | 1.65.1 | Apache-2.0 | |
| postcss | 8.5.34 | MIT | |
| prelude-ls | 1.2.1 | MIT | |
| punycode | 2.3.1 | MIT | |
| qified | 0.10.1 | MIT | |
| rage-edit | 1.2.0 | MIT | |
| rolldown | 1.3.4 | MIT | |
| run-async | 4.0.6 | MIT | |
| rxjs | 7.8.2 | Apache-2.0 | |
| safer-buffer | 2.1.2 | MIT | |
| shebang-command | 2.0.0 | MIT | |
| shebang-regex | 3.0.0 | MIT | |
| signal-exit | 4.1.0 | ISC | |
| source-map-js | 1.2.4 | BSD-3-Clause | |
| std-env | 4.3.0 | MIT | |
| string-width | 4.2.3 | MIT | |
| strip-ansi | 6.0.1 | MIT | |
| supports-color | 7.2.0 | MIT | |
| tailwindcss | 4.3.5 | MIT | |
| tapable | 2.3.4 | MIT | |
| tinybench | 6.2.5 | MIT | |
| tinyexec | 1.4.0 | MIT | |
| tinyglobby | 0.2.17 | MIT | |
| ts-api-utils | 2.5.0 | MIT | |
| tslib | 2.8.1 | 0BSD | facoltativa (binario per piattaforma) |
| tslib | 2.9.1 | 0BSD | |
| type-check | 0.4.0 | MIT | |
| typescript | 6.0.3 | Apache-2.0 | |
| typescript-eslint | 8.74.0 | MIT | |
| undici-types | 8.9.0 | MIT | |
| uri-js | 4.4.1 | BSD-2-Clause | |
| vite | 8.4.0 | MIT | |
| vitest | 5.1.2 | MIT | |
| which | 2.0.2 | ISC | |
| why-is-node-running | 3.2.1 | MIT | |
| word-wrap | 1.2.5 | MIT | |
| wrap-ansi | 6.2.0 | MIT | |
| yocto-queue | 0.1.0 | MIT | |
| yoctocolors | 2.2.0 | MIT | |
| yoctocolors-cjs | 2.1.3 | MIT | |
