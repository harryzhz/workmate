// A real state change keeps delivery and recall tests on the publication path.
export const quantityApps = `<label>数量<input type="range" min="1" max="10" value="2"></label><output>2</output>
<script>document.querySelector("input").addEventListener("input", event => {
  document.querySelector("output").textContent = event.target.value
})</script>`
