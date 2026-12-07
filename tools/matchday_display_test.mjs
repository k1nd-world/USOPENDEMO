// node --test tools/matchday_display_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchdayScore, reactionDelivery } from "../assets/js/lib/matchdayDisplay.js";

test("fixture games align both players, completed sets and current set without adding points", () => {
  for (const [completed,current,setsWon] of [
    [[6,4],[3,2],[1,0]], [[7,5],[1,2],[1,0]], [[4,6],[5,3],[0,1]], [[6,2],[2,4],[1,0]],
  ]) {
    const result=matchdayScore({completedSets:[completed],currentSet:{number:2,games:current}});
    assert.deepEqual(result,{completed:[completed],current:{number:2,games:current},setsWon});
    assert.equal("points" in result,false);
    assert.equal("server" in result,false);
  }
});
test("old compact fixture scores parse safely, while ambiguous strings remain unmodelled", () => {
  assert.deepEqual(matchdayScore({sets:"6–4 3–2"}),{completed:[[6,4]],current:{number:2,games:[3,2]},setsWon:[1,0]});
  assert.deepEqual(matchdayScore({sets:"4-6 5-3"}),{completed:[[4,6]],current:{number:2,games:[5,3]},setsWon:[0,1]});
  for (const sets of ["40–15","6–4 LIVE","3–2 6–4","unknown","<script>"]) assert.equal(matchdayScore({sets}),null);
});
test("completed-only scores do not invent another current set", () => {
  const score=matchdayScore({sets:"7–6 6–4"});
  assert.equal(score.current,null); assert.deepEqual(score.setsWon,[2,0]);
  assert.equal(matchdayScore({completedSets:[[6,4]],currentSet:{number:4,games:[2,1]}}),null);
});
test("public delivery labels follow delivery/outcome flags without a human-queue promise", () => {
  const examples=[
    [{outcome:"clean",deliveredToAthlete:true},"Delivered"],
    [{outcome:"review",deliveredToAthlete:false},"Needs review"],
    [{outcome:"warning",deliveredToAthlete:false},"Withheld"],
    [{outcome:"block",deliveredToAthlete:false},"Withheld"],
    [{outcome:"review",category:"athlete_reply_boundary",deliveredToAthlete:false},"Withheld"],
    [{outcome:"clean",deliveredToAthlete:false},"Withheld"],
  ];
  for (const [decision,label] of examples) {
    const result=reactionDelivery(decision); assert.equal(result.label,label);
    assert.doesNotMatch(result.detail,/human|queued|milliseconds|\d+ms/i);
  }
});
