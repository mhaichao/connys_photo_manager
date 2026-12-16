---
name: test-local-photo-library
description: Use when testing Conny’s Photo Manager, including automated tests, manual UI checks, and test imports. Direct live app tests to this checkout’s small local photo library.
---

# Test with the local photo library

- For any test that uses a real library, point both `PHOTO_HOME` and `PHOTO_MEDIA_HOME` at the absolute path to `library/` in the current checkout. Set both variables in the test shell or child process so the large configured library is never used for testing. Leave `.photo-library` as-is.
- Start a dedicated app instance on a free `PORT` for browser or API checks and connect to that port. Run test imports with the same library overrides.
- Run automated tests with their built-in isolated fixtures where provided.

From the repository root in PowerShell, set the overrides before starting the test command or app instance:

```powershell
$env:PHOTO_HOME = (Resolve-Path -LiteralPath './library').Path
$env:PHOTO_MEDIA_HOME = $env:PHOTO_HOME
```
