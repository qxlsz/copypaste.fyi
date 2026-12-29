# macOS & iOS Apple Shortcut Recipe

Create a zero-dependency Shortcut that turns selected text or your clipboard into an unlisted copypaste link using `POST /api/pastes` (never putting text in a URL).

## Actions (6 steps)

1. **Shortcut Input / Fallback**
   - Enable **Use as Quick Action** (macOS) and **Show in Share Sheet** (iOS/iPadOS) accepting **Text**.
   - Add **If** `Shortcut Input` *has any value* → **Set Variable** `Payload` to `Shortcut Input`.
   - **Otherwise** → **Get Clipboard** → **Set Variable** `Payload` to `Clipboard`.
   - **End If**.

2. **Get Contents of URL**
   - URL: `https://www.copypaste.fyi/api/pastes` *(or your self-hosted HTTPS origin)*
   - Method: `POST`
   - Headers:
     - `Content-Type`: `application/json`
     - *(Optional closed self-host)* `X-CopyPaste-Write-Token`: `<your token>`
   - Request Body: **JSON**
     - `content` (Text): `Payload`
     - `format` (Text): `plain_text`
     - `retention_minutes` (Number): `1440`

3. **Get Dictionary Value**
   - Get Value for `shareableUrl` in `Contents of URL`.

4. **Text** (normalize relative path if self-hosted)
   - If the value starts with `/`, prepend `https://www.copypaste.fyi` (otherwise use it as-is).

5. **Copy to Clipboard**
   - Copy the final URL to Clipboard.

6. **Show Notification**
   - Title: `copypaste.fyi`
   - Body: `Link copied to clipboard`

## Optional: One-Time Burn Variant

Add one extra boolean field in Step 2's JSON body:

- `burn_after_reading` (Boolean): `true`

## Security Notes

- Always use HTTPS when pointing to a remote self-hosted instance.
- Never embed write tokens or encryption keys in query strings.
- For sensitive secrets, use `copypaste send --agent` or enable encryption in the web composer and share the key out of band.
