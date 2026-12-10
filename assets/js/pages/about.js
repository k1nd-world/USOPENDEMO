// assets/js/pages/about.js

import { isPublicExperience } from "../lib/publicExperience.js?v=4.24.1.brand1";

export function renderAbout(outlet) {
  const publicMode = isPublicExperience();
  outlet.innerHTML = `
    <div class="about-wrap">
      <div class="page-head"><div><h1>Community standards</h1></div></div>
      <section class="about-lead">
        <p>Debate the point, the tactics or the referee’s call. Strong opinions, swearing in frustration and celebrating a rival’s loss all have a place here. Threats, hateful language and personal attacks cross the line.</p>
      </section>
      <section aria-labelledby="intimate-images-title">
        <div class="sec-head"><h2 id="intimate-images-title">No pornography or sexually intimate images</h2></div>
        <p>Do not upload pornography or sexually intimate images to K1ND.WORLD. This includes images of sexual activity, explicit genital exposure, or someone undressed in a private, intimate setting. The rule applies to posts and profile photos, including manipulated and AI-generated images. It applies even if everyone depicted agreed to share the image.</p>
        <p>Ordinary portraits, sportswear and match photos are welcome, as is non-sexual health education.</p>
        <p>If an intimate image of you or someone you represent was shared without consent, use the dedicated report below. Anyone can flag imagery that breaks this rule under <strong>Content that breaks the community standards</strong>. Share a link or tell us where you found it. Leave out the image itself.</p>
        <a class="btn btn-ghost" data-link href="/safety?reason=intimate-image">Report an intimate image shared without consent</a>
        <p>Already reported it? You can use your private reference to link a complaint to the original report. You can also complain if you lost the reference.</p>
        <a class="btn btn-ghost" data-link href="/safety?reason=intimate-complaint">Complain about an image report</a>
      </section>
      <section>
        <div class="sec-head"><h2>What happens when you post?</h2><p>K1ND.WORLD checks posts and comments before they appear in the feed.</p></div>
        <div class="ladder">
          <div class="rung ok"><b>Published</b><span>Your contribution passed the check and can appear in the feed.</span></div>
          <div class="rung warn"><b>Needs an edit</b><span>Your draft stays private. Change the wording or send the original for review.</span></div>
          <div class="rung review"><b>Needs review</b><span>When the context is unclear, you can ask a moderator to look at the original.</span></div>
          <div class="rung block"><b>Blocked</b><span>The original cannot be posted. Edit it or appeal the decision.</span></div>
        </div>
        <p><a class="text-link" data-link href="/appeals">Appeal a moderation decision</a></p>
      </section>
      <section aria-labelledby="private-messages-title">
        <div class="sec-head"><h2 id="private-messages-title">Private messages</h2></div>
        <p>Members who follow each other can request a text conversation. The recipient decides whether to accept before seeing the introduction. Either person can close the conversation or block the other account.</p>
        <p>K1ND.WORLD stores and checks messages to deliver them and apply safety rules. Both people can agree to switch off tone checks in that chat. Either can switch them back on. Safety checks and reporting stay available.</p>
        <p>Use <strong>Report this message</strong> to send that message and any details you choose to add to the safety team. The rest of the conversation stays out of the report.</p>
      </section>
      <section aria-labelledby="younger-members-title">
        <div class="sec-head"><h2 id="younger-members-title">Safety for younger members</h2></div>
        <p>Your public profile and posts can be seen by people without an account. Keep your home address, school and phone number out of them.</p>
        <p>If someone threatens you, asks for intimate photos or pressures you to move a conversation somewhere private, you can stop replying, block them and report what happened. You can ask an adult you trust to help.</p>
        <p>Anyone can report a concern about a child without signing in.</p>
        <a class="btn btn-ghost" data-link href="/safety?reason=child-safety">Report a concern about a child</a>
      </section>
      <section>
        <div class="sec-head"><h2>Reporting and complaints</h2></div>
        <p>Use the report control near a post or reply, or open Safety and support. You can report illegal content, content that might harm a child, or an intimate image shared without consent. You can also complain about a safety decision, a restriction on your account, your privacy, or how we handled a report.</p>
        <p>Reports go privately to our safety team. We review the information provided and can restrict or remove harmful content. Save your private reference to see the status and any response. Intimate image reports and related complaints are prioritised.</p>
        <a class="btn btn-ghost" data-link href="/safety">Report a concern or make a complaint</a>
      </section>
      <section>
        <div class="sec-head"><h2>Who can take part?</h2></div>
        <p>Anyone can browse. Invited members can start posts, reply in the feed, like posts and follow people. Supplied preview accounts use simulated verification.</p>
        <p><a class="text-link" data-link href="/verify">See verification details</a></p>
      </section>
      <section>
        <div class="founder-note">
          <div class="founder-note-label">A note from the founder</div>
          <div class="founder-note-grid">
            <h2>Why I am building K1ND.WORLD</h2>
            <div class="founder-note-copy">
              <p>K1ND.WORLD began with a simple question: why do we accept behaviour towards athletes online that would never be tolerated in a stadium, workplace or school?</p>
              <p>As a father of three, I do not believe the next generation should have to choose between taking part online and protecting their wellbeing. Players should not be expected to become their own moderation department after a difficult match.</p>
              <p>This is not about removing criticism, rivalry or emotion from sport. It is about redesigning participation so there is accountability behind every voice, intervention before publication, and a clear safeguarding response when risk escalates.</p>
              <p class="founder-signoff"><strong>Nimesh Chandarana</strong><span>Founder, K1ND.WORLD</span></p>
            </div>
          </div>
        </div>
      </section>

      <section>
        <div class="closing">
          <div><h2>Explore K1ND.WORLD</h2><p>${publicMode ? "See what fans are saying about the latest play." : "Explore the demo and see how it fits together."}</p></div>
          <div class="row gap-12 wrap">
            ${publicMode
              ? `<a class="btn btn-teal" data-link href="/feed">Explore the feed</a><a class="btn btn-ghost" data-link href="/profile" style="background:#fff">View my profile</a>`
              : `<a class="btn btn-teal" data-link href="/demo-lab">Try Demo Lab</a><a class="btn btn-ghost" data-link href="/trust-dashboard" style="background:#fff">Open Control Room</a>`}
          </div>
        </div>
      </section>
    </div>`;
}
