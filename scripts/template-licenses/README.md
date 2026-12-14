# Static third-party license inputs

This directory contains reviewed, static inputs for the mini-program template
sync process. It does not contain a dependency installer or execute upstream
code. The sync implementation and generated templates are maintained separately.

## Artifacts and paths

`manifest.json` has `schemaVersion: 1`, an `artifacts` array, a `components` array,
and a `limitations` array. Each artifact's `source` is relative to this directory.
Its `destinations` are relative to `templates/miniprogram/`. Artifact SHA-256
values cover the exact source bytes, including line endings and whitespace.

- `taro-third-party.LICENSE.txt` is a reconstructed, deliberately over-inclusive
  supplement. Copy the same bytes to `taro-todo/THIRD_PARTY_NOTICES.txt`,
  `taro-todo/taro.js.LICENSE.txt`, `taro-todo/vendors.js.LICENSE.txt`, and
  `taro-todo/pages/index/index.js.LICENSE.txt`. These copies satisfy the existing
  banner paths with a disclosed superset; they are not recovered extraction
  outputs and do not claim which notices originally belonged to each chunk.
- `vant.LICENSE.txt` is the complete, unmodified official Vant license from the
  maintainer-selected `v1.11.7` tag, resolved to commit
  `963b975aeecb662c512735be8bf11d1ce4949a3f`. Its destination is
  `vant/miniprogram_npm/@vant/weapp/LICENSE`.
- `weui.LICENSE.txt` is the complete, unmodified official WeUI-WXSS license from
  commit `a448d76bfc84b74c0d0f79617d55ad6bb1dff978`, including that file's own
  third-party dependency attributions. Its destination is
  `weui/THIRD_PARTY_LICENSES.txt`.
- `weui-legacy.LICENSE.txt` preserves the observed legacy style header exactly,
  including `Copyright 2016, wechat ui team`, and supplements it with complete MIT
  terms from the identified official WeUI license. Its destinations are
  `base/pages/lib/weui.LICENSE.txt` and
  `subpackages/page/common/lib/weui.LICENSE.txt`. It is explicitly reconstructed,
  not an original legacy release attachment.

## Source extraction and integrity

Full license files and standalone copyright notices were fetched with GitHub's
contents API using `gh api`, decoded from base64, and checked against their Git
blob SHA-1 values. No upstream code was executed and no dependencies were
installed. The exact decoded source bytes are enclosed between labeled source
boundaries in the Taro supplement; no copyright holder, year, terms, or original
whitespace inside those boundaries was rewritten. In particular, the Taro
license's `Copyright (c) 2018 ` line has a blank holder in the source and remains
unchanged. Source files can have different line endings.

Each `components` entry records a repository, a comparison `ref`, a source
`path`, and concrete attribution evidence. A `blobSha` identifies the Git blob.
A component `sha256` covers the raw decoded upstream file, not an aggregate
section. The legacy stylesheet records instead identify the complete verified
stylesheet bytes; the supplement retains their observed header, not the entire
stylesheet.

For example, inspect an upstream source with:

```sh
gh api 'repos/NervJS/taro/contents/LICENSE?ref=v3.3.0'
gh api 'repos/youzan/vant-weapp/contents/LICENSE?ref=963b975aeecb662c512735be8bf11d1ce4949a3f'
gh api 'repos/weui/weui-wxss/contents/LICENSE.txt?ref=a448d76bfc84b74c0d0f79617d55ad6bb1dff978'
```

The `content` field is base64. Preserve its decoded bytes when refreshing these
inputs, then update artifact hashes and review the provenance and limitations.
Do not relabel a comparison release as a recovered build dependency version.

## Taro evidence and complete module-number review

The reference distribution is `didi/dimina` commit
`bbab5e96948d80e102dbbd374012f257aa00cf89`, directory
`examples/miniprogram/taro-todo`. Its three JavaScript banners reference absent
license attachments. The fixed tree, its predecessor location, and the first
import commit `0b3b3b164b1eccf7b1a986c58ba5ed9a0cd310d8` did not provide those
attachments or a matching lockfile. The supplement does not alter or replace the
repository-level Apache license.

All module numbers from 0 through 74 were reviewed across the distributed chunks.
There are 72 defined modules; 48, 49, and 72 are absent, not unattributed modules.
The following classifications cover every defined module:

- Taro code family: `taro.js` modules 0, 2, 11, 26, 27, 42, 50, 52, 73, and 74.
  Module 2 also contains the reflection implementation and TypeScript helpers.
- React and JSX runtime: `vendors.js` modules 1, 7, 53, and 61. Module 53 embeds
  `version="17.0.2"`; this is the only exact React/Taro build version directly
  established by the inspected code.
- ReactIs: `vendors.js` modules 45, 54, 55, and 56. Two different implementations
  are present; 16.13.1 and 17.0.2 were comparison releases, not recovered versions.
- Scheduler: `vendors.js` modules 35 and 59.
- React reconciler: `vendors.js` modules 46 and 57.
- ReactRedux: `vendors.js` modules 18 and 20.
- InversifyJS: `vendors.js` module 4, imported by Taro's runtime.
- Redux: `vendors.js` module 17, including `legacy_createStore`, `@@redux/INIT`,
  and the minified Redux error URL.
- Redux DevTools extension wrapper: `app.js` module 47, including
  `composeWithDevTools` and `__REDUX_DEVTOOLS_EXTENSION_COMPOSE__`. This identifies
  the small npm wrapper, not distribution of the browser extension itself.
- object-assign: `vendors.js` module 33.
- hoist-non-react-statics: `vendors.js` module 38; its Yahoo BSD terms must not be
  replaced with MIT.
- Babel helpers: `vendors.js` modules 3, 5, 6, 8, 9, 10, 12, 15, 16, 19, 21,
  22, 24, 25, 28, 29, 30, 31, 32, 39, 40, and 41; `taro.js` modules 34, 36,
  37, 43, and 44. Additional transformed helper bodies occur in concatenated
  application modules.
- classnames: `pages/index/index.js` module 23.
- Reselect: inline in `pages/index/index.js` module 70, not module 68. Evidence
  includes the exact `Selector creators expect all input-selectors to be
  functions` error and `resultFunc`, `dependencies`, `recomputations`, and
  `resetRecomputations` properties. Its full official MIT license is included.
- webpack: `vendors.js` modules 51 and 58, corresponding to global/module shims,
  plus the unnumbered bootstrap in `runtime.js`.
- Application/demo code: `common.js` modules 13 and 14 contain todo constants;
  page module 70 and `app.js` module 71 contain the todo application alongside
  concatenated code identified above. Module 60 and page modules 62 through 69
  are empty extracted-style placeholders, including module 68.
- `comp.js` and `custom-wrapper.js` only load the already classified Taro
  modules 73 and 74; they define no additional third-party modules.

## Limits that must remain visible

- This is not a complete SBOM, a legal opinion, or proof of complete compliance.
- The original three extracted attachments have not been recovered. Reusing the
  supplement at all three banner paths is a disclosed superset, not restoration.
- Source refs identify official license comparison snapshots. Except React
  17.0.2, exact versions of bundled Taro and React-family dependencies are not
  established. The Vant source ref is the explicitly requested license input.
- The redux-devtools-extension 2.13.9 npm archive lacks a license file, and its
  advertised gitHead was not resolvable in the declared repository during
  research. Its included license is a separately pinned official repository
  snapshot, not a recovered historical npm attachment.
- Reflection code and legacy TypeScript helpers carry Microsoft Apache-2.0
  notices. A newer tslib release with 0BSD terms is not a substitute for the
  identified legacy notice. Standalone official CopyrightNotice files and full
  corresponding Apache licenses are retained.
- The `Copyright (C) Microsoft` header seen in the official comparison Taro npm
  archive is also preserved as an explicitly labeled observed header; the
  archive source and SHA-1 are recorded beside it. The independently fetched
  CopyrightNotice files are preserved without normalization.
- Lodash was seen in a comparison package's dependency metadata, but was not
  attributed to shipped code by this review. No Lodash, core-js, or regenerator
  component is asserted solely from dependency metadata.
- The complete official WeUI-WXSS license names development dependencies; those
  upstream attributions are retained verbatim without asserting they all ship in
  the selected template.
- An owner must decide whether these disclosed, reconstructed supplements are
  sufficient for distribution or whether original build materials are required.
