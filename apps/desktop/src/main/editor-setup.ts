export const editorSetupHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'">
<title>Kinema · Choose a host</title><style>
:root{color-scheme:dark;font:16px system-ui;background:#0b0b0c;color:#eee}body{max-width:620px;margin:64px auto;padding:24px}h1{font-size:32px}section{border:1px solid #38383b;border-radius:12px;padding:24px;margin:24px 0}p{line-height:1.55;color:#bbb}button,input{font:inherit;padding:12px;border:1px solid #555;border-radius:6px;background:#242426;color:#fff}button{cursor:pointer}button:disabled{opacity:.5}input{box-sizing:border-box;width:100%;margin:8px 0 16px}#status{white-space:pre-wrap}#roots{overflow-wrap:anywhere;white-space:pre-line}label{display:block}
</style><script src="kinema-editor://setup/app.js" defer></script></head><body>
<h1>Your edit. Your host.</h1><p>Host your projects on this Mac, or join an existing Kinema server. Your media stays with the host.</p>
<section><h2>Host on this Mac</h2><p>Closing the window keeps hosting active. Sleep interrupts jobs and disconnects other devices; quitting stops the host. Only the folders you choose are available for indexing.</p>
<button id="roots-button">Choose media folders</button><p id="roots">No media folders selected.</p><button id="host">Host on this Mac</button> <button id="stop">Stop hosting</button></section>
<section><h2>Connect to server</h2><p>Sign in on the server with this device. No local database or media service starts.</p><label for="origin">Server HTTPS address</label><input id="origin" type="url" placeholder="https://edit.example.com" autocomplete="url"><button id="connect">Connect to server</button></section>
<p id="status" role="status" aria-live="polite"></p></body></html>`;

export const editorSetupScript = `
const status = document.getElementById('status');
window.kinemaEditorShell.invoke('state').then(result => {
 document.getElementById('roots').textContent = result.roots.join('\\n') || 'No media folders selected.';
 if (result.origin) status.textContent = 'Hosting is active on this Mac.';
}).catch(error => { status.textContent = error.message; });
for (const [id, action] of [['roots-button','roots'],['host','host'],['connect','connect'],['stop','stop']]) {
 document.getElementById(id).addEventListener('click', async () => {
  const buttons = [...document.querySelectorAll('button')]; buttons.forEach(b => b.disabled = true);
  status.textContent = action === 'host' ? 'Starting the private database and host…' : 'Working…';
  try {
   const result = await window.kinemaEditorShell.invoke(action, document.getElementById('origin').value);
   if (result.roots) document.getElementById('roots').textContent = result.roots.join('\\n') || 'No media folders selected.';
   status.textContent = result.origin ? (action === 'stop' ? 'Hosting is still active.' : 'Connected. Your editor is open in its own window.') : action === 'stop' ? 'Hosting stopped.' : '';
  } catch (error) { status.textContent = error.message || String(error); }
  finally { buttons.forEach(b => b.disabled = false); }
 });
}
`;
