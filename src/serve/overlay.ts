const controls = `<div id="maestro-feedback"><button type="button" id="maestro-feedback-toggle">Feedback</button><form id="maestro-feedback-form" hidden><textarea name="text" aria-label="Feedback" required></textarea><button type="submit">Send</button></form></div>
<style>
#maestro-feedback { position: fixed; right: 1rem; bottom: 1rem; z-index: 2147483647; font: 14px system-ui, sans-serif; color: #111; }
#maestro-feedback button { cursor: pointer; padding: .5rem .8rem; }
#maestro-feedback form { margin-top: .4rem; padding: .6rem; background: white; border: 1px solid #888; box-shadow: 0 2px 12px #0004; }
#maestro-feedback textarea { display: block; width: 20rem; height: 6rem; margin-bottom: .4rem; }
@media (prefers-color-scheme: dark) { #maestro-feedback { color: #eee; } #maestro-feedback form { background: #222; } }
</style>
<script>
const maestroEvents = new EventSource("/events");
maestroEvents.onmessage = () => location.reload();
const maestroToggle = document.getElementById('maestro-feedback-toggle');
const maestroForm = document.getElementById('maestro-feedback-form');
maestroToggle.addEventListener('click', () => { maestroForm.hidden = !maestroForm.hidden; });
maestroForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = maestroForm.elements.namedItem('text').value;
  const response = await fetch('/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: location.pathname, text }) });
  if (response.ok) { maestroForm.reset(); maestroForm.hidden = true; }
});
</script>`;

export function overlay(page: string): string {
  const bodyEnd = /<\/body\s*>/i;
  return bodyEnd.test(page) ? page.replace(bodyEnd, `${controls}</body>`) : page + controls;
}
