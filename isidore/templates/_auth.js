// Session auth: on the first load with a valid ?token=, persist it in a
// session cookie so later requests and page-to-page navigation don't need to
// carry the token in the URL. The cookie is session-scoped (cleared when the
// browser closes) and intentionally JS-readable so it can be forwarded as a
// Bearer header. The token is dropped from the address bar once stored.
const TOKEN_COOKIE = "isidore_token";
function readCookie(name) {
  const m = document.cookie.match(new RegExp("(?:^|;\\s*)" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : "";
}
function writeCookie(name, value) {
  document.cookie = name + "=" + encodeURIComponent(value) + "; path=/; SameSite=Lax";
}
function getToken() {
  const params = new URLSearchParams(location.search);
  const q = params.get("token");
  if (q) {
    writeCookie(TOKEN_COOKIE, q);
    params.delete("token");
    const qs = params.toString();
    history.replaceState(null, "", location.pathname + (qs ? "?" + qs : ""));
    return q;
  }
  return readCookie(TOKEN_COOKIE);
}
const TOKEN = getToken();