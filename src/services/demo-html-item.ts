// The one `show_html` item the demo seeds (routes/demo-fixtures.ts), so the
// "html-pane" visual scene has an agent chart to show. Static inline SVG, as an
// agent would be told to write it.
export const DEMO_HTML_ITEM = {
  title: "Login attempts per minute",
  html: `<!doctype html>
<html><head><style>
  body { font: 14px system-ui, sans-serif; margin: 24px; color: #1b1b1f; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  p { margin: 0 0 16px; color: #555; }
  .limit { color: #b3261e; }
</style></head><body>
<h1>Login attempts per minute</h1>
<p>Before and after the rate limiter. <span class="limit">Red line: 5 per minute.</span></p>
<svg width="420" height="220" viewBox="0 0 420 220" role="img" aria-label="Bar chart">
  <line x1="30" y1="190" x2="410" y2="190" stroke="#999"/>
  <line x1="30" y1="130" x2="410" y2="130" stroke="#b3261e" stroke-dasharray="4 3"/>
  <rect x="50" y="40" width="40" height="150" fill="#6b7fd7"/>
  <rect x="110" y="70" width="40" height="120" fill="#6b7fd7"/>
  <rect x="170" y="30" width="40" height="160" fill="#6b7fd7"/>
  <rect x="230" y="135" width="40" height="55" fill="#3b9d6a"/>
  <rect x="290" y="140" width="40" height="50" fill="#3b9d6a"/>
  <rect x="350" y="150" width="40" height="40" fill="#3b9d6a"/>
  <text x="50" y="208" font-size="11">Mon</text><text x="110" y="208" font-size="11">Tue</text>
  <text x="170" y="208" font-size="11">Wed</text><text x="230" y="208" font-size="11">Thu</text>
  <text x="290" y="208" font-size="11">Fri</text><text x="350" y="208" font-size="11">Sat</text>
</svg>
</body></html>`,
};
