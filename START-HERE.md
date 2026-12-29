# DevBridge AI v1.0 release candidate

This source copy is based on Git archive 86f183d4d26eb5e872537644306ec35d61b6ac4b. The supplied archive remains unchanged. This candidate is for Windows verification of the user-started IDE workflow. Production paid automatic review is still blocked.

## Check the build on Windows

Extract the whole ZIP, including the .agents directory, to a fresh, short local path such as C:\DevBridgeRC. Open PowerShell in the folder containing this file. Use Windows 11, Node.js 24, npm, Windows PowerShell and the Windows .NET Framework C# compiler. Run without elevation.

```powershell
node .\Verify-Windows.mjs
```

This will fetch locked development dependencies using npm if needed, build the five MCP bundles and unsigned installer, run local tests with provider doubles, then install, check, repair and uninstall a disposable copy under TEMP using /no-registry. No active plugin update, live AI review, real wallet or hosted database is needed. The Windows tests exercise the real native sandbox. Use a fresh extraction for each run so existing builds remain intact. The verifier does not run the optional PGlite database tests.

On success, read `installer/dist/windows-results.json`. Keep `installer/dist/DevBridge-AI-Setup.exe` for local evaluation only. The temporary install checks the embedded payload. It does not register the live Edge host or change the active IDE. On failure keep the output and stop before installing or changing configuration.

## Release status

Read `RELEASE-CHECK.md` for the verified scope and open integration issues. The earlier Windows report describes the previous build. Rebuild all generated scripts from source, including the original tracked ChatGPT automation bundle. Preserve any existing MCP configuration backups. Leave test-only auto-review flags off outside a disposable test.
