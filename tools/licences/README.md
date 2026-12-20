# Licence templates

The SPDX templates `scan_release.mjs` matches a repository's licence files against, copied unchanged
from the SPDX License List data, release v3.29.0 (`spdx/license-list-data` at commit
`31ba1a50e5397e00a304dbadc76531740e89ee48`, folder `template/`): 0BSD, AGPL-3.0, Apache-2.0,
BSD-2-Clause, BSD-3-Clause, BSL-1.0, EPL-2.0, GPL-2.0, GPL-3.0, ISC, LGPL-2.1, LGPL-3.0, MIT,
MPL-2.0, Unlicense and Zlib.

A licence file passes when its words, in order, are a template's: case, punctuation and layout
don't count, and lines that are only a copyright notice ("Copyright", "(c)" or "©", years, and a
holder's name of at most 12 words, with an optional company suffix) are skipped. It may not have letters outside ASCII outside those lines. `<<beginOptional>>` parts may
be left out. A `<<var>>` part matches the alternatives its `match` pattern lists, except that a
pattern allowing any text matches at most a few words, none of them a word such as "not", "only" or
"sell" that could add a condition. `scan_release.mjs` stops on a pattern it doesn't know, so a new
or updated template is looked at before it is used.
