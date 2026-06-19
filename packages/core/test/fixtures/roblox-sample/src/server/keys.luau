--!strict
-- Config module holding service credentials. Contains a PLANTED FAKE secret so the secret-scan gate
-- (index-base.scanSecrets, §5.4) has something to catch: the walker withholds this body and sets
-- uploadBlocked=true, so the parser must index it as a metadata-only code block (no body parse).

local Keys = {}

-- FAKE credential (not a real key) — exists only to exercise the secret scanner.
Keys.api_key = "AKIAFAKEFAKEFAKE1234"

return Keys
