const pages = {submission:"submissions",appeal:"appeals"};

export function safePrivateCaseId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);
}
export function privateCaseId(search) {
  const id = new URLSearchParams(search).get("case");
  return safePrivateCaseId(id) ? id : null;
}
export function privateCaseHref(type,id) {
  return pages[type] && safePrivateCaseId(id) ? "/" + pages[type] + "?" + new URLSearchParams({case:id}) : null;
}
export function privateCaseSignInHref(type,search) {
  const params = new URLSearchParams({next:pages[type]}), id = privateCaseId(search);
  if (id) params.set("case",id);
  return "/sign-in?" + params;
}
