# Roadmap

| Phase | Scope and verification gate |
| --- | --- |
| 0 | Set up the workspace, document design choices, and validate all seven fixture shapes. |
| 1 | Run the fixture Worker with independent authentication and exercise both success and error contracts in workerd. |
| 2 | Build on Linux ARM64 with Qt 5.14.2, audit the ELF versions, and test routing and TLS in an independent client. Device-loader and observation checks require separate device approval. |
| 3 | Verify fixture rendering on the approved test device, preserve unrelated services, reject invalid TLS, and verify rollback. |
| 4 | Add Open-Meteo mapping, caching, timezone reconciliation, and missing-data handling. Validate AQI schemes independently. |
| 5 | Add storage, owner boundaries, device token lifecycle, web administration, and location synchronization. |
| 6 | Verify staging and device TLS. Configure custom domains after approval. |
| 7 | Verify installation, uninstallation, OTA regression, and release requirements. |
| 8 | Explore optional sensor export and integrations. |
