import { conversationHref, conversationRequest } from "./conversation.js";
import { returnToSocialProfile } from "./socialPresentation.js";
import { privateCaseId } from "./privateCase.js";

function publicContinuation(search) {
  const source = new URLSearchParams(search), result = new URLSearchParams();
  const next = source.get("next");
  if (next === "conversation") {
    const request = conversationRequest(search);
    if (request.postId) {
      result.set("next", next); result.set("post", request.postId);
      if (request.replyId) result.set("reply", request.replyId);
      if (request.from) result.set("from", request.from);
      result.set("tab", request.tab);
    }
  } else if (next === "public-profile" && returnToSocialProfile(source) !== "/feed") {
    result.set("next", next); result.set("profile", source.get("profile"));
    if (["posts", "replies", "about", "followers", "following"].includes(source.get("tab"))) result.set("tab", source.get("tab"));
    if (source.get("tab") === "posts" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(source.get("activity") || "")) result.set("activity", source.get("activity"));
  }
  return result;
}

function continuation(search) {
  const next = new URLSearchParams(search).get("next");
  if (!["appeals", "submissions", "notifications", "delete-account"].includes(next)) return publicContinuation(search);
  const result = new URLSearchParams({next});
  const id = privateCaseId(search);
  if (id && ["appeals", "submissions"].includes(next)) result.set("case", id);
  return result;
}

export function signupHref(search = "") {
  const query = publicContinuation(search).toString();
  return "/profile" + (query ? "?" + query : "");
}

export function signupSignInHref(search = "") {
  const query = publicContinuation(search);
  query.set("account", "personal");
  return "/sign-in?" + query;
}

export function returnToPublicActivity(search = "") {
  const context = publicContinuation(search);
  if (context.get("next") === "conversation") {
    const request = conversationRequest(context);
    return { href:conversationHref(request.postId, request), label:"the conversation" };
  }
  if (context.get("next") === "public-profile") {
    return { href:returnToSocialProfile(context), label:"the profile you were viewing" };
  }
  return null;
}

export function recoveryHref(search = "") {
  const query = continuation(search).toString();
  return "/recover-account" + (query ? "?" + query : "");
}
export function recoverySignInHref(search = "") {
  const query = continuation(search); query.set("account", "personal");
  return "/sign-in?" + query;
}
