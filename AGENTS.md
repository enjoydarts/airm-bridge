# AirM-Bridge repository instructions

- Use strict TypeScript and English identifiers and code. Keep public repository documentation in English and internal research and verification records in Japanese in the designated private vault.
- Label evidence as a prior device observation, static evidence, a local result, or a hypothesis. Use fixture contracts for observed API shapes and list unverified behavior separately in internal records.
- Scope device-side work to the owner's CGS2 running firmware 4.5.6_0175. Disable device integration on every unrecognized model, firmware, or application hash.
- Preserve the vendor binary, its TLS verification, and OTA. Exclude vendor signatures, secrets, identity data, headers, cookies, and client certificates from independent requests. Use independent credentials.
- Match explicit host, method, and path allowlists. Preserve unrelated requests and keep logging free of credentials, device identifiers, and location history.
- Get approval for device operations. Get separate approval for persistent device changes, DNS changes, or production deployments. Establish backup hashes, rollback, and watchdog behavior before device experiments.
- Use readelf version information and confirm dependencies with the target loader before claiming device ABI compatibility. Record phase evidence and open questions in the private vault.
- Check official dependency documentation and licensing. Keep vendor binaries, private captures, and secrets out of Git.
