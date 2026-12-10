# firmware-keys

This folder holds the GPG signing keys that firmware packages in `../firmware-catalogue.json` may be signed with.

- `fingerprints.txt`: one 40-hex GPG fingerprint per line (lines starting with `#` are comments). The broker
  (`broker/firmwarecatalogue.ts`) refuses any catalogue entry whose `signer` is not listed here.
- Key files (`*.pub`, `*.asc`): the public keys themselves, kept beside the list so `rpm -K` can be run against them.

## Adding a key

1. Fetch the key from HPE (the publisher's own download site).
2. Cross-check its fingerprint against a second, independent origin (for example HPE's published key page and a
   copy in a signed package); do not trust a single download.
3. Add the key file here and its fingerprint as a new line in `fingerprints.txt`.
4. The owner reviews the commit. Agents never add a key on their own.

No addresses or site values belong in this folder.
