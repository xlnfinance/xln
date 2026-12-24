# When does an order between two networks open, and when is it over?

Both pages are given exactly as they were asked, and every answer in full. On the third version GLM and Grok agreed. Kimi and both Opus found cases without an end, or an open order that is called refused. The fourth version repairs these cases. Grok agreed with it. Opus 5.5 found one more: a lock that the hub took back and could not send again would keep its other half waiting. The code already ends such a lock after one day, as Opus 5.5 proposes; the page said it wrongly. Kimi, GLM and Opus 5.6 did not vote on the fourth version. The integrator checked the code against the tests T1 to T15.

## Question, third version

You review one design page before any code is written, third and last round. Answer from this text only. No tools. At most 30 lines.
First line: VERDICT: APPROVE or VERDICT: AMEND. AMEND only with a concrete sequence of messages, crashes or dishonest acts that breaks an invariant
although the rule is implemented as written, or with a smaller design that you spell out.

BACKGROUND
A payment network. A user and a hub share an Account per network: a two-party state, every change is a frame signed by both. A frame of one side is
"pending" at its proposer until the other side answers with its signature (ACK). One frame per height. If both sides propose at the same height, the LEFT
side wins: LEFT ignores the frame of RIGHT, and RIGHT takes its own frame back, puts its transactions into its queue again and judges the frame of LEFT.
A side that receives a frame and does not sign it stores nothing of it: an unanswered frame lives only at its proposer, which sends it again until it is answered.
A signed state carries a proof nonce. On the chain the state with the higher nonce that both parties signed wins a dispute.
The user runs the wallet's node, which holds the keys and both of the user's Entities (one per network). One step of that node writes both of them to disk together or
neither. The hub has one Entity per network too, but they agree only by messages. A hub is not trusted.

A cross-network swap: the user sells money on network S and buys on network T with the same hub. First the user signs a permission for one order, stored in both
Entities of the user. Then the hub proposes two frames that belong together: a lock in Account S (user pays hub) and a lock in Account T (hub pays user). Each frame holds
only its lock. Both locks open with one secret ladder that only the hub knows. The hub reveals a ratio on S to take its part there, and the same reveal pays the user on T.
FIXED RULES, not up for discussion: the wallet signs both halves or neither, in one step. An order that is open has no expiry and is removed only through the hub or by a
dispute. An order may OPEN only within one day after the user signed it; the wallet's own clock decides that.

THE FAULT, reproduced by tests on the current code
F1. The user pays with the same money while the order opens. The user's frame wins the height in S. The hub takes its S half back, and it does not fit any more.
Its T half stays pending. The wallet never answers a lone half. Account T is blocked in both directions for good, also after a year.
F2. The wallet refuses the T half because the hub would owe more than the user's limit. The refusal is a signature of the unchanged state T with a nonce above the half.
The hub keeps BOTH halves pending and waits until the user pays back debt in exactly this token. Until then both Accounts carry nothing else. The wallet shows
"waiting" for ever. About 900 lines in two engines serve this waiting.

WHAT CHANGED SINCE ROUND 2
Your sequences had one cause: the page said what to do with a pair, and left open what a single half means that comes again, comes late or comes while the wallet may not sign.
This page gives one ordered rule for every half: first look at its Account (ACK, LATER, JUDGED), then give the order one verdict. A committed half is answered with its ACK again and is never refused.
A settlement on its way is LATER, and I2 names it. The rest of the page is unchanged in meaning.

#### Existing facts that the first two pages left out
- The two halves of an opening leave the hub in ONE transport frame. A half whose partner is not ready waits in the hub's outbox and never travels alone.
- The wallet's Runtime takes both halves in one step and writes both Entities to disk together.
- The two ACKs travel together too, and the hub's Runtime takes both or neither.
- A permission is stored in both Entities of the user and is consumed when the pair commits.
- An opening frame holds its one lock and nothing else.

#### The fault (red tests exist)
F1. The user spends the money while the order opens. The user's frame wins the height in S, the S lock does not fit any more, the T half stays pending at the hub for ever.
F2. The wallet refuses T because of its limit. The hub keeps both halves pending until the user repays debt in exactly that token.

#### Rule of the wallet
For every half in the message, first look at its Account:
- ACK: the half is the Account's committed head. Its answer is repeated.
- LATER: the wallet may not sign on this base now. Its own LEFT frame is pending at that height, or the half does not follow the committed head, or a signed settlement of this Account is on its way. No answer, nothing is stored.
- JUDGED: everything else.
If no half is JUDGED, nothing more happens. Otherwise the order gets one verdict:
- YES when both halves of the order came in this message, both are JUDGED, both Entities hold the permission, the signature of the user is younger than one day, and both locks are valid and fit. The wallet signs both.
- WAIT when the only thing missing is a LATER half: no answer.
- NO in every other case: no permission, too late, alone, invalid, no money, above the limit. Every JUDGED half is refused (the unchanged state of that Account, signed with a nonce above the half), the permission is deleted in BOTH Entities, and the first reason is kept for the person.

#### Rule of the hub
H1. The hub takes a half back only when it holds a newer signature of the wallet in that Account: a refusal, or a frame of the wallet that won the height.
H2. After a refusal the order is over in that hub Entity: the lock is not queued again, its secret is never revealed.
H3. After a lost height the lock goes back into the queue like every transaction. If it does not fit any more, the order is over in that hub Entity.
H4. The outbox sends a half together with its partner while the order is alive in the other hub Entity. When the order is over there, it sends the half alone, marked with the reason, and the wallet refuses it. The same holds for a lock that is still queued: it is not dropped, because then the wallet would never hear of the end and the person would see no reason (I6).
H5. The clock of the hub ends only a lock that was never sent. A half that was sent may be signed by the wallet already, so it is sent again and the wallet answers.

#### What this deletes
`targetCreditRefusal`, `publishCreditRefusal`, `isTargetRepayment` and everything that waits for a repayment, in both engines, with its tests. No state of an order waits without an end.

#### Invariants
I1. The wallet holds both locks or neither, at every moment and after every crash.
I2. While the wallet is online, a half is pending for one exchange of messages, plus one for every frame of the wallet that wins the height of its partner. A signed settlement on its way delays this until it ends, at most until the opening is a day old: then the other half is refused.
I3. The two sides never hold different committed states of one Account.
I4. A refused order never opens, and its secret is never revealed. An open order is never refused and never shown as "did not open".
I5. No side takes back a signed frame without a newer signature of the other side.
I6. Whenever an order does not open, the person sees why.
I7. Both engines produce the same state for the same inputs.

#### Tests, written before the code
T1 F1: afterwards payments work in both Accounts and in both directions, and the reason is stored.
T2 F2: the same without any repayment. Both halves are refused in one step.
T3 One of two refusals is lost, the user raises the limit, that half comes again alone. It is refused again.
T4 The wallet commits the pair, both answers are lost, the hub sends the pair again. ACKs are repeated, the order opens.
T5 A crash before and after the refusing step: either both permissions exist and nothing was answered, or both are gone and both answers are sent.
T6 The wallet was offline. The old pair arrives after the wallet's own frame, or after a newer hub frame. Nothing of it commits, and the current pair or lone half ends the order.
T7 A dishonest wallet refuses T and signs S. The hub never reveals, its money is unchanged, the user gets the lock back by the normal removal.
T8 The half that lost its height still fits: the order opens. All four combinations of LEFT and RIGHT.
T9 The wallet makes ten payments in a row while an order opens. When they pause, the order is open or refused, and both Accounts work.
T10 The same traces through both engines, equal state hashes.
T11 Only one committed half comes again, alone or beside an invalid partner. Its ACK is repeated, nothing is refused, the order stays open.
T12 A signed settlement is on its way in S while the pair arrives. Nothing is signed. After it ends the order opens. When it does not end within a day, T is refused and T works again.
T13 A second pair for an order that is already open is refused in the Accounts where it is judged, and the open order is untouched.

QUESTIONS
Q1. The best sequence you can find that breaks an invariant, with the rule that lets it through, or "none".
Q2. Is there an end for every half in every order of messages, crashes and lost answers? Name one without an end, or "yes".
Q3. Is anything here not needed?

## Question, fourth version

You review one design page before any code is written, last round, repeated for the two reviewers who objected. Answer from this text only. No tools. At most 30 lines.
First line: VERDICT: APPROVE or VERDICT: AMEND. AMEND only with a concrete sequence of messages, crashes or dishonest acts that breaks an invariant
although the rule is implemented as written, or with a smaller design that you spell out.

BACKGROUND
A payment network. A user and a hub share an Account per network: a two-party state, every change is a frame signed by both. A frame of one side is
"pending" at its proposer until the other side answers with its signature (ACK). One frame per height. If both sides propose at the same height, the LEFT
side wins: LEFT ignores the frame of RIGHT, and RIGHT takes its own frame back, puts its transactions into its queue again and judges the frame of LEFT.
A side that receives a frame and does not sign it stores nothing of it: an unanswered frame lives only at its proposer, which sends it again until it is answered.
A signed state carries a proof nonce. On the chain the state with the higher nonce that both parties signed wins a dispute.
The user runs the wallet's node, which holds the keys and both of the user's Entities (one per network). One step of that node writes both of them to disk together or
neither. The hub has one Entity per network too, but they agree only by messages. A hub is not trusted.

A cross-network swap: the user sells money on network S and buys on network T with the same hub. First the user signs a permission for one order, stored in both
Entities of the user. Then the hub proposes two frames that belong together: a lock in Account S (user pays hub) and a lock in Account T (hub pays user). Each frame holds
only its lock. Both locks open with one secret ladder that only the hub knows. The hub reveals a ratio on S to take its part there, and the same reveal pays the user on T.
FIXED RULES, not up for discussion: the wallet signs both halves or neither, in one step. An order that is open has no expiry and is removed only through the hub or by a
dispute. An order may OPEN only within one day after the user signed it; the wallet's own clock decides that.

THE FAULT, reproduced by tests on the current code
F1. The user pays with the same money while the order opens. The user's frame wins the height in S. The hub takes its S half back, and it does not fit any more.
Its T half stays pending. The wallet never answers a lone half. Account T is blocked in both directions for good, also after a year.
F2. The wallet refuses the T half because the hub would owe more than the user's limit. The refusal is a signature of the unchanged state T with a nonce above the half.
The hub keeps BOTH halves pending and waits until the user pays back debt in exactly this token. Until then both Accounts carry nothing else. The wallet shows
"waiting" for ever. About 900 lines in two engines serve this waiting.

WHAT CHANGED SINCE YOUR LAST ANSWER
1. The wallet's own clock ends a permission whose halves never travelled (W-DAY). This was the open end that both of you named.
2. A half of an order that is already open never gives a verdict on that order (first bullet of the verdict).
3. A settlement on its way blocks its Account by itself, with or without an order. Its ends are named under the facts.
4. The day counts from the signature of the user everywhere.

#### Existing facts that the first two pages left out
- The two halves of an opening leave the hub in ONE transport frame. A half whose partner is not ready waits in the hub's outbox and never travels alone.
- The wallet's Runtime takes both halves in one step and writes both Entities to disk together.
- The two ACKs travel together too, and the hub's Runtime takes both or neither.
- A permission is stored in both Entities of the user and is consumed when the pair commits.
- An opening frame holds its one lock and nothing else.
- A signed settlement on its way freezes its Account for everything, not only for an opening. Both parties hold it, each of them can send it to the chain, and a dispute ends it if nobody can. So LATER by a settlement ends when the settlement ends.

#### The fault (red tests exist)
F1. The user spends the money while the order opens. The user's frame wins the height in S, the S lock does not fit any more, the T half stays pending at the hub for ever.
F2. The wallet refuses T because of its limit. The hub keeps both halves pending until the user repays debt in exactly that token.

#### Rule of the wallet
For every half in the message, first look at its Account:
- ACK: the half is the Account's committed head. Its answer is repeated.
- LATER: the wallet may not sign on this base now. Its own LEFT frame is pending at that height, or the half does not follow the committed head, or a signed settlement of this Account is on its way. No answer, nothing is stored.
- JUDGED: everything else.
If no half is JUDGED, nothing more happens. If the order is already open (its permission was consumed by a commit), every JUDGED half is refused as a frame, no reason is stored and the order is not touched. Otherwise the order gets one verdict:
- YES when both halves of the order came in this message, both are JUDGED, both Entities hold the permission, the signature of the user is younger than one day, and both locks are valid and fit. The wallet signs both.
- WAIT when the only condition of YES that is not met is a LATER half: no answer, nothing is stored.
- NO in every other case: no permission, too late, alone, invalid, no money, above the limit. Every JUDGED half is refused (the unchanged state of that Account, signed with a nonce above the half), the permission is deleted in BOTH Entities, and the first reason is kept for the person.

W-DAY. When a permission is one day old and not consumed, the wallet ends the order by its own clock: it deletes the permission in both Entities and keeps the reason "too late". YES needs a signature younger than one day by the same function, so no order that could still open is ended. A half that comes later finds no permission and is refused.

#### Rule of the hub
H1. The hub takes a half back only when it holds a newer signature of the wallet in that Account: a refusal, or a frame of the wallet that won the height.
H2. After a refusal the order is over in that hub Entity: the lock is not queued again, its secret is never revealed.
H3. After a lost height the lock goes back into the queue like every transaction. If it does not fit any more, the order is over in that hub Entity.
H4. The outbox sends a half together with its partner while the order is alive in the other hub Entity. When the order is over there, it sends the half alone, marked with the reason, and the wallet refuses it. The same holds for a lock that is still queued: it is not dropped, because then the wallet would never hear of the end and the person would see no reason (I6).
H5. The clock of the hub ends only a lock that was never sent. A half that was sent may be signed by the wallet already, so it is sent again and the wallet answers.

#### What this deletes
`targetCreditRefusal`, `publishCreditRefusal`, `isTargetRepayment` and everything that waits for a repayment, in both engines, with its tests. No state of an order waits without an end.

#### Invariants
I1. The wallet holds both locks or neither, at every moment and after every crash.
I2. While the wallet is online, a half is pending for one exchange of messages, plus one for every frame of the wallet that wins the height of its partner. A signed settlement on its way delays this until it ends, at most until the signature of the user is a day old: then the other half is refused.
I3. The two sides never hold different committed states of one Account.
I4. A refused order never opens, and its secret is never revealed. An open order is never refused and never shown as "did not open".
I5. No side takes back a signed frame without a newer signature of the other side.
I6. Whenever an order does not open, the person sees why.
I7. Both engines produce the same state for the same inputs.

#### Tests, written before the code
T1 F1: afterwards payments work in both Accounts and in both directions, and the reason is stored.
T2 F2: the same without any repayment. Both halves are refused in one step.
T3 One of two refusals is lost, the user raises the limit, that half comes again alone. It is refused again.
T4 The wallet commits the pair, both answers are lost, the hub sends the pair again. ACKs are repeated, the order opens.
T5 A crash before and after the refusing step: either both permissions exist and nothing was answered, or both are gone and both answers are sent.
T6 The wallet was offline. The old pair arrives after the wallet's own frame, or after a newer hub frame. Nothing of it commits, and the current pair or lone half ends the order.
T7 A dishonest wallet refuses T and signs S. The hub never reveals, its money is unchanged, the user gets the lock back by the normal removal.
T8 The half that lost its height still fits: the order opens. All four combinations of LEFT and RIGHT.
T9 The wallet makes ten payments in a row while an order opens. When they pause, the order is open or refused, and both Accounts work.
T10 The same traces through both engines, equal state hashes.
T11 Only one committed half comes again, alone or beside an invalid partner. Its ACK is repeated, an invalid partner is refused as a frame, no reason is stored, the order stays open.
T12 A signed settlement is on its way in S while the pair arrives. Nothing is signed. After it ends the order opens. When it does not end within a day, T is refused and T works again.
T13 A second pair for an order that is already open is refused in the Accounts where it is judged, and the open order is untouched.
T14 The wallet is RIGHT, refuses a half and then signs its own payment at the same height. A late copy of that half arrives. The same refusal goes out again, the payment stays pending and commits once.
T15 The hub never presents the order. After one day both permissions are gone and the reason is stored. A pair that comes later is refused.

QUESTIONS
Q1. The best sequence you can find that breaks an invariant, with the rule that lets it through, or "none".
Q2. Is there an end for every half in every order of messages, crashes and lost answers? Name one without an end, or "yes".
Q3. Is anything here not needed?

## GLM 5.4

VERDICT: APPROVE

Q1: none. Two places where the words must be read as the tests read them, or a red test fails:
- "Follows the committed head" is by height only. A refusal signs the unchanged state and does not move the head. If it did (nonce in the hash), then in T3 with the user RIGHT in T the limit raise loses the height, the re-sent half sits on the old base, is LATER for ever, and the hub holds no newer wallet signature to take it back (H1): T blocked, I2 broken.
- "The only thing missing is a LATER half" means the only unmet YES-condition. A permission older than a day with S LATER is two unmet conditions → NO, T refused. Read the other way, T12 and the bound in I2 fail.
- I4/T13: "the first reason is kept" must not write onto an order whose permission was consumed. T13 pins it; say so in the rule.

Q2: yes. Every half ends one of three ways: ACK (committed), refusal (NO), or the hub takes it back under H1/H3 and sends it alone under H4. Each LATER cause ends: own LEFT frame pending → it wins → H1; below head → a newer frame is committed → the hub holds a newer wallet signature → H1; settlement on its way → it ends, or after a day the partner is refused and the order is over regardless. The only half that stays LATER is one in an Account the hub itself blocks.

Q3: Not needed:
- H4's last sentence (a queued lock is not dropped but sent alone). The partner half is always sent alone with the reason in the same situation, and when the order died in the other Entity the wallet produced the reason itself. I6 holds without it; H2/H3 alone clean the queue.
- The wallet rule need not read the hub's reason mark: "alone" decides NO; the mark is for display only.
- WAIT needs "nothing stored" written explicitly, as LATER has; otherwise an implementer may keep the JUDGED half across the wait.

## Grok 4.7, third version

VERDICT: APPROVE

Q1. none. With the rule as written, a half is ACK, LATER, or JUDGED before any order verdict, and a committed half is only re-ACKed. F1 ends when the S height is lost: H1 takes that half back, H3 ends the order in S if the lock no longer fits, H4 sends T alone, and the wallet answers NO, deletes the permission in both Entities, and keeps the reason. F2 ends in one NO: both JUDGED halves are refused, the permission is deleted, and nothing waits for a repayment. A lone half, a late half, a half beside a LATER partner, a lost refusal, a lost ACK pair, a crash around the refuse step, and a settlement still on its way all follow that same order. YES still writes both locks or neither. A refusal is a newer signature of the unchanged state, so I3 and I5 hold. After NO the permission is gone, so the order cannot open later, and H2 keeps the secret unrevealed.

Q2. yes. While the wallet is online, LATER lasts only while its own LEFT frame, a stale base, or a signed settlement is unresolved. Hub resend plus H1 then yields ACK, a new pair, or a lone half that the wallet refuses. After one day the wallet answers NO even if the partner is still LATER, which ends T12. An unsent lock ends on the hub clock under H5. A sent half stays in flight until the wallet answers.

Q3. nothing. ACK, LATER, JUDGED, the three verdicts, H1–H5, and T1–T13 each close a resend, crash, limit, height, or display case that the two faults and the single-half gaps require.

## Kimi K3.1 Pro

VERDICT: AMEND

**Q1.** Let order O already be open. The hub sends O’s committed S half again beside an invalid T partner.
S is ACK; T is JUDGED. YES fails because both halves must be JUDGED and valid; WAIT fails because neither is LATER.
The mandatory NO therefore refuses T. This violates I4 (“an open order is never refused”) and T11 (“nothing is refused”).
After receiving that refusal, H2 can also suppress revelation even though O already opened.
Add an explicit same-open-order replay branch before NO, distinct from a genuinely second pair under T13.

**Q2.** No. In T12, suppose the S settlement remains in flight after the day-old deadline and T is refused.
The hub then sends S alone, as H4 requires. S is still LATER, so “no half is JUDGED” applies and nothing is answered.
The T refusal supplies no newer S signature for H1 withdrawal. If that settlement never ends, S remains pending indefinitely.
Thus H4’s assertion that the wallet refuses the lone half is false for a LATER half; its terminal handling needs specification.

**Q3.** Only the repeated F1/F2 exposition is editorially redundant. No remaining protocol mechanism is clearly unnecessary;
deleting the repayment-waiting machinery is the substantive simplification.

## Claude Opus 5.5, third version

VERDICT: AMEND

**Q1. Two sequences break an invariant, and both follow the rule as written.**

(a) I6 breaks, and so does the claim that "no state of an order waits without an end". The hub never proposes the pair. Nothing dishonest is needed for this: the permission message can be lost, the hub can crash before it saves the permission, or the hub can decline for lack of liquidity. The hub's clock then ends the locks it never sent (H5). H4 only sends a half when the other Entity ends the order, so here nothing reaches the wallet. No wallet rule acts without a half arriving, so the permission stays in both Entities for ever. The person sees "waiting" with no end and no reason.

(b) I4 breaks: an open order gets shown as "did not open". The pair commits and the permission is used up. A dishonest hub then sends the committed S half again together with a new T frame for the same order (T11 with an invalid partner, or T13). S is classed ACK and T is classed JUDGED, so the rule goes to the verdict. The verdict is NO because of "not both JUDGED" or "no permission". T is refused, which is harmless. But NO also keeps a first reason for the person, so the open order now carries a "did not open" reason. This also contradicts T11, which says "nothing is refused". The rule refuses the JUDGED partner.

**Smaller design that fixes both:**
- **W1. Wallet clock.** Once a permission is one day old and not used up, the wallet deletes it from both Entities in one step and stores the reason "hub did not open it within a day". YES already requires a signature younger than one day, so this never stops an order that could still open. Any half that arrives later finds no permission, gets NO, and is refused. This also gives the day bound in I2 for the case where both halves are LATER: today nothing happens there, because no half is JUDGED.
- **W2. Order already open.** If the order's permission was used up by a commit, its JUDGED halves are refused as plain frames. The wallet gives no verdict, keeps no reason and deletes nothing. T11 should then say the invalid partner is refused and the order stays open, the same as T13.
- **Small wording fix.** I2 counts the day from "the opening" but the rule counts it from the user's signature. Pick one; the rule's version is the stricter one.

**Q2. No.** Sequence (a) has no end: a permission whose halves never travel. W1 gives it an end.

There is also a LATER-by-settlement case that is only conditionally safe. After NO, the lone S half stays LATER for as long as the settlement is on its way. If only the hub can submit that settlement, a hub that never submits it blocks Account S for good. The wallet must be able to submit the settlement itself (or take it to a dispute); the page should say so.

**Q3. Not needed once W1 exists:**
- The last two sentences of H4 (a queued lock is "not dropped" and is sent alone only to be refused).
- The worry in H5 about locks that were never sent.

The hub can drop locks it never sent without telling the wallet, because the wallet's own clock supplies the end and the reason. The "marked with the reason" tag on a lone half becomes optional: it only makes the reason more specific, since the wallet refuses a lone half anyway.

Everything else I checked holds: ACK-first, LATER for a wallet frame that won the height, both halves in one step, H1–H3, and T1–T13 apart from T11.

## Claude Opus 5.6

VERDICT: AMEND

Three small additions to the wallet rule. The rest of the design holds.

**Q1. Best sequence: an old half undoes a newer wallet frame (breaks I3 and I5).** Wallet is RIGHT in S, hub is LEFT.
1. The hub sends the pair twice; the second copy is delayed. The S half has height h, nonce n+1.
2. The wallet refuses the first copy with nonce n+2. The hub receives this and the order is over.
3. The user pays. The wallet proposes P at height h, nonce n+3. The hub signs and commits P; its ACK is on the way.
4. The delayed copy arrives. It is not the head, it follows the wallet's committed head, and the pending frame is a RIGHT frame, so it is not LATER. It is JUDGED.
5. As RIGHT, the wallet takes P back, queues the payment again and refuses with n+2. The hub has P committed at h; the wallet is at h-1 and may propose the payment a second time.

The rule that lets it through is "JUDGED: everything else". T6 describes the situation, but the rule does not deliver its result.
**Fix A.** Add a class between ACK and LATER. ANSWERED: the half follows the committed head, but its nonce is not above the wallet's last refusal in this Account. Repeat that same refusal and leave the wallet's own pending frame alone. Store the last refusal per Account. This also covers a lost refusal, because the hub then takes its half back and accepts P.

**Second sequence: the order ends and the wallet never hears of it (breaks I6).** Wallet is LEFT in both Accounts.
1. While the pair is on its way, the user spends the money in S and lowers the limit in T.
2. Both wallet frames win their heights. Neither lock fits, so H3 ends the order in both hub Entities.
3. No half exists that H4 could send. Both permissions stay and the wallet shows "waiting" for ever.

H5 gives the same result when neither lock was ever sent, and so does a hub that stays silent.
**Fix B.** When a permission is one day old and unconsumed, the wallet deletes it in both Entities in one step and stores "did not open in time". This is safe: from then on every half would get NO anyway.

**Third sequence: an open order gets a failure reason (breaks I4).** A dishonest hub sends a second pair for an open order. The verdict is NO, "no permission", and NO stores a reason, so the open order can be shown as "did not open". T13 forbids this; the rule does not.
**Fix C.** Store a reason only in the step that deletes an existing permission.

**Q2.** For halves: yes, with Fix A, provided messages eventually arrive and a settlement eventually ends. Without Fix A, the fork above can block S. For the order itself: no, the second sequence has no end until Fix B is in.

**Q3.** Nothing must go. H4's clause for queued locks becomes optional with Fix B, but I would keep it: it gives the person the real reason at once, not a generic one after a day.

**Tests to add.** T14: a delayed refused half arrives while the wallet's RIGHT frame is pending and already committed at the hub. T15: both locks stop fitting, or the hub stays silent; after one day both permissions are gone and a reason is shown. T13: also assert that no reason is stored.

## Grok 4.7

VERDICT: APPROVE

Q1. none. Honest steps keep I1: YES writes both locks and consumes the permission in one disk step; NO refuses every JUDGED half and deletes the permission in both Entities; WAIT and LATER store nothing. A crash leaves both permissions or neither (T5). After YES, a resent pair is two ACKs (T4). After the order is open, a JUDGED half is refused as a frame and the order stays (T11, T13). F1 ends because S LATER yields WAIT, the wallet frame that wins S lets H1/H3 take that half back, and H4 then sends T alone so the wallet can NO. F2 ends because a limit miss is NO on both JUDGED halves in one step, with no repayment wait. A lost refusal is refused again on the lone half (T3). W-DAY and the same one-day check on YES close a permission whose halves never arrived, and a late pair finds no permission (T15). A settlement makes that Account LATER; after one day the other JUDGED half is NO, and the delayed half is refused when it can be judged (T12). H2 keeps the secret unrevealed after any refusal, including a dishonest split sign (T7). H1 and I5 match: a half is taken back only after a refusal or a wallet frame that won that height.

Q2. yes. While the wallet is online, a pending half ends by ACK, by NO, by WAIT then a later JUDGE, or by W-DAY then NO. Hub resend covers lost answers (H5). A LATER half whose height was already lost is a stale copy: H1 already took that half back, so the current pair or lone half ends the order (T6). Offline time is outside I2; on return the same rules run.

Q3. none. ACK replay, WAIT, W-DAY, dual permission delete, H4’s lone half with a reason, and H5 are each used by a listed test or invariant.

## Claude Opus 5.5

VERDICT: AMEND

**Q1. A break of I2 and T12, with the rules applied as written**

Setup: the wallet is LEFT in S and RIGHT in T, and the hub is honest.
1. The hub sends the pair: the S half at height h and the T half at height k. At the same moment the wallet's own S frame at h is pending. That frame carries or leads to a signed settlement in S. Since the wallet is LEFT, its frame wins.
2. The wallet's rule finds the S half LATER (its own LEFT frame is pending) and the T half JUDGED. The verdict is WAIT: no answer, nothing stored.
3. The hub signs the wallet's frame. By H1 it takes the S half back, and by H3 it puts the lock back in the queue, where it still fits. But the settlement is now on its way, which freezes S, so the lock cannot be proposed again.
4. The T half stays pending, and it is not sent again:
   - The outbox fact says a half whose partner is not ready never travels alone.
   - H4 sends a half alone only when the order is over in the other hub Entity, and the order is still alive in S.
   - H5 lets the hub's clock end only a lock that was never sent.
5. After one day, W-DAY deletes the permission on the wallet's side. That sends no message. The hub's T half stays pending, and since the wallet is RIGHT in T, its own frames cannot win that height. Account T stays blocked in both directions until the S settlement ends. That can take as long as a dispute, not one day.

This breaks the "at most until the signature of the user is a day old" part of I2, and the T-half promise of T12. T12 only covers the case where the S half is still pending, so the pair keeps being sent and the wallet can refuse T.

**The smaller design: change H5 to this**

"The hub's clock ends every lock that sits in its queue, whether it was never sent or was taken back under H1, once the user's signature is one day old. The day is counted on the hub's clock. A half that is pending is only sent again."

After that, H4 sends T alone with the reason, and the wallet refuses it, because the permission is gone or the half is alone. This is safe:
- No order is lost. After a day the wallet would refuse that lock anyway, since YES needs a signature younger than one day.
- Clock skew only shifts which side ends the order first. Either way the result is a refusal, so I4 holds.

Add a test: T12b, where the settlement is signed after the S half is taken back and before it is proposed again.

**Q2. Every half has an end, with one gap and one caveat**
- The gap: the end in Q1 depends on the settlement ending, not on the day. The change above fixes that.
- The caveat: say whether a settlement's end can move the committed head under a half that is still pending. If it can, that half is then "not following the committed head", so it is LATER for ever. The wallet stays silent, H1 never gets a newer signature, and the half never ends. If it can, the hub must take the half back when the settlement ends (H1 plus H3), instead of waiting for a signature from the wallet.

**Q3. Nothing important is extra**
- The reason the hub marks on a lone half (H4) is only for display. The wallet refuses that half as "alone" in any case. Keep the mark only if the reason the person sees should be the hub's reason rather than "alone".
- The rest is needed: WAIT, the open-order bullet, and W-DAY. Deleting the repayment wait is correct.
