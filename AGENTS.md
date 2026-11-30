# Working on pi-exa

- Keep the extension source-loaded and limited to the three keyed tools in [README.md](README.md). Use Pi’s TypeBox and Node’s native fetch; do not add another runtime dependency or provider path.
- When changing a request or response field, check the [Exa OpenAPI spec](https://exa.ai/docs/exa-spec.yaml). Keep API keys, raw API errors, and live requests out of tests and CI.
- Check tool behavior at the registered tool boundary with mocked HTTP. For manifest or loader changes, also run the real Pi load smoke check on both CI versions. See [Development](README.md#development).
