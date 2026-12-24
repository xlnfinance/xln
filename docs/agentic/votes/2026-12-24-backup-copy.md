# Which copy of a wallet may replace another one?

The page below is the last version. Kimi and both Opus agreed two versions earlier, GLM one version earlier, Grok with this one. Every change between them answers an objection: a tower that the device does not know yet, and a restore over an empty wallet. Each answer is given in full.

## Question

### Code review question, last page: nobody replaces a backup that is ahead of him

You review one rule of a browser wallet. You have no tools and no repository: everything you need is on this page. The first line of your answer is `APPROVE` or `AMEND`. An AMEND needs a concrete sequence of events in which THIS rule loses money, loses a good copy, or locks a person out, and the smallest change that repairs it. Wishes and wording go below an APPROVE. Keep the answer under 500 words.

#### How it works today

- The keys of a wallet are derived from a name plus a passphrase, or from 24 words. The same input always gives the same keys. A third kind is a random test wallet whose key stays on the device.
- The state is NOT derivable from the keys. It holds the bilateral Accounts with a hub, signed by both sides, and lives in the browser database of one device.
- After every change (and by itself about once per 100 blocks) the wallet encrypts its whole state and sends this copy to every backup server that the person uses (a "tower"). The tower cannot read it. It checks the owner's signature, keeps one copy per wallet, and replaces it when the new one has a larger height (a counter of the wallet's own log, which grows also when nothing happens).
- A hub ignores a wallet that is behind the last state both have signed. Then only a newer copy or a dispute on the chain helps.
- Restore exists: the person ticks "Restore", chooses "from tower" or "from file". Without the tick nobody looks whether a copy exists.

What goes wrong: (A) the same name and passphrase on a new device opens an empty wallet, whose height grows by itself until its backup replaces the only good copy. (B) An old file is restored although the tower holds a newer copy. (C) Two devices overwrite each other's copies.

#### Facts that the first page left out

- F1. In one browser a wallet runs in one tab only. Opening it in another tab first drains and closes the first one. A copy is always made from the live state at the moment of sending and is never sent a second time.
- F2. A tower also holds evidence for disputes. It is ordered by the nonce of the signed proof, not by this rule, and does not change.
- F3. A device that is behind cannot move money wrongly: the hub ignores its frames. A dispute may only use a state that both have signed, a newer signed state replaces an older one within a day, and nobody is fined for starting with an older one.
- F5. On the login page a restore runs only on a device that has no state of this wallet yet. If there is one, the page names the way: open the wallet, then Settings, Backups, "Load a newer state", which is the button of rule 3 for a file or for a tower address that the person types.
- F4. The format changes together with a reset of the test network. A tower refuses uploads of an older app, which do not name the replaced copy.

#### The rule

**1. Look.** When a person typed keys and this device has no state for them, the wallet asks the tower before it creates anything.
- "Found" means: a copy that decrypts with this key and verifies. Its restore is the main button.
- "Nothing" (every tower that was asked said so): a new wallet, as today, without an extra step.
- No answer, or a copy that cannot be read: the wallet says so. Try again, restore from a file, or continue as a new wallet.
- Words or keys that were generated on this device a moment ago are not asked about.

**2. Swap.** An upload names the hash of the copy that it replaces at this very tower, or "none". The owner's signature covers it. The tower accepts the upload only when that is the newest copy it holds, otherwise it answers with the hash it holds. It compares no heights any more.

**3. Compare.** A wallet may name the hash of a copy only when its present state grew out of the state in this copy (it sent the copy itself and has restored nothing since), or when it has fetched the copy, decrypted it, and found it ahead nowhere. "Ahead" is decided per Account by the height of the last state that both sides signed, and per company with several directors by the height that its directors signed; an Account or Entity that one side lacks counts as behind there. At equal height the side that holds a next state signed by this owner, which the other side lacks, is ahead there: the hub may have accepted it already, and only its holder can repeat it. A restore forgets every remembered hash. The first upload runs two seconds after the wallet opens, so a device that is behind learns it at once. After a refusal the wallet fetches the copy and compares:
- The copy is ahead nowhere: the wallet makes a new copy of its present state and sends it over that hash. The person sees nothing. This covers a lost answer, copies from before this rule, a tower that was offline or lost its last hour, and a file that was newer than the tower.
- The copy is ahead somewhere and behind nowhere: nothing is sent to this tower. "This wallet was used on another device on <date>. Load the newer state." On the click the wallet first stops and drains, as for a second tab (F1), compares once more with its state at that moment, saves a backup file of it, and replaces it only when the copy is still ahead somewhere and behind nowhere. Otherwise it shows the new result and goes on.
- Each is ahead somewhere: nothing is sent to this tower, both stay, and the person is asked to save a file of this device.
- The copy carries the owner's signature but cannot be read: a newer version of the app wrote it. Nothing is sent to this tower, and the person is asked to update.
- What the tower returned is not signed by the owner: the tower is broken. The person reads that this device is not backed up there, and may save a file or add another tower.
The comparison runs again at every new height of the wallet, also while a notice is open, and the notice follows the newest result; within one height it runs once (and once more on the click), so a tower that lies cannot keep the wallet busy. Example: two devices signed different next states at the same height, and each is ahead somewhere. When the signature of the hub arrives on one of them, its height is larger, the copy is ahead nowhere any more, and the upload goes through by itself. A tower that holds nothing answers "none": there is nothing to compare, and the wallet sends a first upload.

**4. File.** On a device without state of this wallet (F5), after a file is opened and before it becomes the state, the same comparison runs against the tower, when it answers. When the tower's copy is ahead, it is offered first, with both dates.

**5. Nobody is locked out.** A tower that is silent, wrong or gone changes nothing but a warning. While a notice of rule 3 is open the wallet works as before: it can answer disputes, leave through the chain and save files.

#### Invariants
- V1. A copy at an honest tower is replaced only by a state that is behind it nowhere, a sent proposal at the same height included.
- V2. The state on a device is replaced only after a click of the person, after a file of it was saved, and only by a copy that is behind it nowhere at that moment.
- V3. A new person with a working tower sees nothing of this.

#### Known and accepted
- "Each is ahead somewhere" needs two devices that were open at the same time. Both states stay, one at the tower and one in a file. Joining them Account by Account is a later page.
- Only the towers that this device knows can be asked. A person with an own tower types its address at "Restore", as today. The swap rule protects the copy there in any case.
- Two devices that are open at the same moment can still both sign. The hub accepts only one of them per Account height, and the other is then "behind" by rule 3.
- When the device is lost and the tower lost its last hour, no rule for uploads helps.

## Kimi K3.1 Pro

APPROVE

The predecessor-hash swap fixes the original failures without relying on wallet heights:

- **(A) Empty replacement device:** Even if the person continues after a timeout, its first upload names `"none"`. An honest tower holding a copy rejects it and returns that copy’s hash. The subsequent comparison finds the empty device behind, so the good copy is not replaced.
- **(B) Old file:** The file is compared with an answering tower before installation, and a newer tower copy is offered first. If the person nevertheless installs the old file, remembered hashes are forgotten; the next upload triggers another comparison, leaving the newer tower copy untouched.
- **(C) Concurrent devices:** The compare-and-swap permits only one writer over a given tower hash. The loser must fetch and compare. Divergent states are both preserved; a strictly newer state is loaded only after draining, saving the current state, and comparing again.

The equal-height proposal rule closes the remaining monetary edge case: a backup containing an owner-signed next state is not silently replaced by one lacking it. Dispute evidence is independent of backup replacement, and stale states cannot move money or incur a dispute penalty under F3.

Unreadable, unauthenticated, silent, or unavailable towers never authorize an overwrite. Notices do not obstruct disputes, chain exit, or file exports. Legacy copies enter through the same refusal-and-comparison path, while F4 prevents older clients from bypassing the swap protocol. A genuinely new wallet still follows the unchanged “Nothing” path.

Non-blocking clarification: rule 4 could explicitly repeat that installing a file must satisfy V2 against the device’s current live state—drain, save that state, and install only when the candidate is behind it nowhere. V2 already requires this; spelling it out would remove ambiguity.

## Claude Opus 5.5

APPROVE

I couldn't build a sequence where this rule loses money, loses a good copy, or locks a person out, given F1–F4.

- **(A) New device:** Rule 1 offers the tower copy before anything is created. If the person picks "continue as a new wallet" anyway, the empty wallet's first upload names "none". The tower refuses because it already holds a copy. The fetched copy is ahead and behind nowhere, so the person gets the notice and the good copy stays.
- **(B) Old file:** Rule 4 offers the tower copy first. If the tower is silent at that moment, the restore forgets every remembered hash. The next upload is then refused and compared the same way.
- **(C) Two devices:** The swap in rule 2 means an upload only lands on a copy the uploader has seen and judged behind it nowhere. The equal-height tiebreak keeps a sent but unanswered proposal. A tower that lies can only fail to store, and the person is warned.
- **Behind device acting:** A device that is behind can't move money (F3). If it later loses its newer state, the tower's dispute evidence (F2) protects the funds.

Wishes and wording, none of which blocks the rule:

1. **The tower holds nothing.** Say a tower lost everything, not just its last hour. It refuses an upload that names H and answers "none". There is no copy to fetch, and none of the five outcomes covers this. Read literally, "not signed by the owner" calls the tower broken, so this honest tower would never get this wallet's backup again. That is worse than today, where the next upload would simply be accepted. Fix: treat "none" as an empty copy, which is ahead nowhere, and send over "none".

2. **"Each is ahead somewhere needs two devices open at the same time" is false.** Device A is used on Monday on Account X and then closed. On Tuesday, old device B opens and gets the notice for X. Rule 5 lets it "work as before", so the person pays on Account Y, where B was level with the copy and the hub accepts it. B is now ahead on Y and behind on X, so both states stay. After that:
   - B's activity on Y never reaches this tower.
   - When A opens again, its upload names its own copy and is accepted. A never compares anything, so it doesn't learn it is behind on Y. "A device that is behind learns it at once" doesn't hold here.

   Nothing is lost (B keeps its state, a file is asked for, and F2 still holds the evidence), but sequential use, problem (C), ends up in the case left for a later page. Either fix the sentence, or stop new frames that this device starts while a "Load the newer state" notice is open. Disputes, leaving through the chain and saving files would still work.

3. **One comparison per height vs. the click.** When the person clicks, the wallet "compares once more", which a strict reading of the per-height limit forbids if the height hasn't changed. Exempt the click.

4. **Equal height doesn't mean the same state.** Two different states signed by both sides at the same height currently count as "ahead nowhere", so one silently replaces the other. With an honest hub this can't happen. Counting each side as ahead there costs almost nothing and covers a hub that signs two different states.

5. **Removed Accounts.** If an Account or Entity is ever deleted from the state, for example after a cooperative close, "lacks counts as behind" breaks V1. A device that still holds the closed Account would count as ahead nowhere and silently replace the newer copy. If deletion exists, keep a marker for the closed Account at its final height.

6. **Rule 1 shown to the person.** When there is no answer and the person chooses "continue as a new wallet", tell them that a copy found later will be offered. That is what happens, and it makes the choice less scary.

## Claude Opus 5.6

APPROVE

I found no sequence in which the rule, read together with its invariants, loses money, loses the only good copy, or locks a person out.

**What I tried**
- **Empty wallet after a silent tower (A):** its first upload names "none" and is refused. The copy is ahead, so it is offered and not replaced.
- **Old file while the tower is silent (B):** the restore forgets all hashes, so the first upload forces a comparison.
- **Two devices (C):** the second swap names a stale hash and is refused. If the copy changes between comparison and upload, the swap fails again.
- **Lost answer, or a tower rolled back by an hour:** the wallet either sent the copy the tower now holds, or fetches and compares it. Neither puts an older state over a newer one.
- **Equal heights with different sent proposals:** each side is ahead, so both stay. Once the hub accepts one, the heights decide.
- **Payment during the click:** drain first, then compare again, covers it.
- **Lying or broken tower:** it can only deny backup at itself, and the person is told.

**Wording to tighten (not conditions)**

1. **Rule 4 names only the tower.** If the device already holds a state, the file must also be compared with that state. V2 demands this, but rule 4 read alone would let an old file replace a newer device state while the tower is silent. Add: "and against the state of this device, if there is one; V2 applies."

2. **The bracket in rule 3 is weaker than its sentence.** "It sent the copy itself and has restored nothing since" does not prove that the present state grew out of that copy. Suppose state 5 is uploaded and its hash is remembered, but the browser crashes before state 5 reaches the disk. The wallet reopens at state 4 and still remembers the hash of 5. The main sentence forbids naming it, but the bracket would allow it. Upload only states already written to disk, or store the hash in the same database transaction as its state.

3. **The first "Known and accepted" item is not accurate.** "Each is ahead somewhere" does not need two devices open at the same time. One new device is enough: the tower is silent, the person continues as a new wallet and opens an Account with hub B, then the tower returns with the Account at hub A. Both states survive, and A can be reached by typing the same keys in another browser, so this is not a lockout. But this device has no state for A, so it cannot use or dispute that Account. The notice should say: "Your other Accounts are in the tower's copy. Open this wallet in another browser to use them."

**Two facts to check in the code**
- **Can an Account's signed height restart, for example when it is reopened after a dispute?** If so, an old copy at height 500 would look ahead of the reopened Account at height 3. Compare the reopening count first, then the height.
- **Are closed Accounts deleted from the state?** If so, an old copy that still has one looks ahead there. Keep a small closed marker with the last height.

If either answer is yes, "ahead" needs that addition before release. The page does not say, so I do not count it against the rule.

## GLM 5.4

APPROVE

Checked: the swap rule closes (A), (B) and (C). Every path to a tower's slot goes through "name the newest hash", and the two ways to earn that hash both guarantee the replacement is behind nowhere: *grew out of* (nothing else can touch the state — F1, F5, and a restore forgets), and *fetched and found ahead nowhere*. Per-Account signed height, not the own log, kills the self-growing empty wallet of (A). The click flow re-compares after the drain, so a proposal the hub countersigned in the meantime blocks the load. A lying or replaying tower can only serve owner-signed copies: an old one is behind somewhere and gets overwritten, a newer one is genuinely newer.

Wishes (wording; I found no sequence that loses money, a good copy, or access):

1. **Rule 3, click path.** Make "backup file written" an explicit precondition of the replace. If the browser blocks or the person dismisses the download, stop at the notice. V2 says "after a file of it was saved"; the rule text should say the wallet checks it.

2. **Rule 1, unreadable copy.** Add "update the app" to the three options. Rule 3 says it, rule 1 doesn't.

3. **"An Account that one side lacks counts as behind there."** Say whether a closed/settled Account stays in the state. If the wallet prunes it, a device that closed an Account sees every older copy as ahead there, and the click loads the older state back over it (the closed Account reappears, then is re-pruned and re-uploaded — a silent one-time regression). Smallest fix: "lacks" means never had; an Account closed on chain does not count.

4. **Entities.** "The height that its directors signed" — confirm whether a next state signed by other directors but not by this owner makes its holder ahead. Today it does not, so a device lacking those signatures may overwrite a copy that carries them. Harmless if the proposal still needs this owner's signature; say so.

5. **Rule 4.** When file and tower are each ahead somewhere, say that and show both dates; "offered first" reads as if the tower copy always wins.

6. **Rule 3, notice text.** Add "this device is not backed up at ‹tower› until you load". Rule 5 promises a warning; the quoted text is an instruction, not one.

## Grok 4.7, first answer

AMEND

The rule can lock a person out of a backup that still exists.

Sequence:
1. Alice’s only current backup sits on a tower this new device does not already know. She has always typed that tower’s address on Restore. Her hub Accounts are at signed height 20. The device that held that state is gone. She still has a file of height 20, or she can still name the tower.
2. On the new device she types the same name and passphrase. Rule 1 asks only the towers this device already knows. Each of those answers “Nothing”.
3. Rule 1 then creates a new wallet “as today, without an extra step.” The browser now holds empty state for these keys. The empty wallet’s log height starts growing.
4. F5 now refuses Restore: “This browser profile already has data for this wallet.” The only exception is the Rule 3 button, and that button loads a copy from a tower already in the compare path. She cannot type the tower she actually used, and she cannot open the height-20 file.
5. The hub ignores this empty wallet, because it is behind the last state both sides signed. Rule 5 still lets the empty wallet run, but it cannot reach the good copy. She is locked out of the funds on this device.

The same trap appears if every known tower is silent, Rule 1 allows “continue as a new wallet,” empty state is written, and her only good copy is the file. F5 then blocks the file while the towers are still silent.

The swap rule does keep an honest tower from accepting the empty upload, so the tower copy is not overwritten. The failure is lockout, and with the old device gone that lockout is loss of access to the money.

Smallest repair: writing the empty wallet must not close Restore. Until this device holds a hub-signed Account or Entity for these keys, a restore from a file or from a tower address the person types still runs, and Rule 4 still compares that file with any tower that answers. After the first hub-signed state, F5 stays as it is. A new person whose known towers all say “Nothing” still gets a wallet with no extra warning; Restore simply remains possible while the local wallet has never been signed.

## Grok 4.7

VERDICT
APPROVE

Rule 1 stops a fresh device from creating a wallet while a readable tower copy exists: restore is the main button, and a silent or unreadable tower still allows retry, a file, or a new wallet. Rule 2 makes each honest tower a compare-and-swap on the named hash, so a larger idle height cannot replace the stored copy. Rule 3 lets a wallet name that hash only by lineage or after it fetches, decrypts, and finds the copy ahead nowhere. A behind wallet, a fork, an unreadable newer copy, and a bad tower signature all leave the tower copy in place. The first upload two seconds after open, plus a compare after every refusal, surfaces a stale device at once. Rule 4 compares a file with the tower on a device that has no state yet and offers a newer tower copy first. Rule 5, with F3, keeps a silent tower or a behind device from trapping funds: the hub ignores stale frames, disputes and chain exit still work, and a file can be saved.

V1 holds because an honest tower replaces its copy only when the upload names the copy it currently stores, and this wallet may name that hash only when the copy is ahead nowhere, including a sent proposal at the same height. V2 holds because local state is replaced only after the person clicks, the wallet drains, the compare runs again, and a file of the live state is saved, and only by a copy that is behind nowhere at that moment. V3 holds because a new person whose towers answer “Nothing” gets the same create path as today.

A is closed: the same keys on a new device meet Look, and any empty wallet that still appears is behind the tower copy, so swap and compare refuse the upload. B is closed: a file opened on an empty device is compared with the tower, and a stale state that still becomes local cannot swap over a newer copy. C is closed: the second writer is refused, fetches, and then uploads, offers load, or keeps both sides of a fork.

Wishes: run fetch-and-compare on every upload, including the lineage path, so a local regression still cannot replace the copy last sent; say which copy is restored when two known towers disagree; say that loading a file on a device that already has state uses the same V2 check and forgets remembered hashes.
