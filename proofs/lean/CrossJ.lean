/-
Cross-chain swap: the atomic pair, proved for one order.

Two theorems carry the design, and neither party trusts the other in them:

  user_safe  an honest user against any hub: what the user pays on Source never exceeds what one ratio gives there,
             and Target pays the user at least what the same ratio gives here.
  hub_safe   an honest hub against any user: Source pays the hub what it is owed, and Target pays out no more than
             the one ratio the hub disclosed.

The `loses` theorems are the designs that were proposed and refused. Each is the same machine with one rule changed and
a run that loses the whole amount. Read them before proposing to drop a rule.

What is assumed, and therefore not proved here (see report.md):
  A1  A transaction an honest party sends at time t is on its chain by t + M (M = RESPONSE_SECONDS, 24 h).
  A2  In a dispute the newest state signed by both sides settles the Account, because the honest side answers in time.
  A3  Signatures and hashes cannot be forged.
Amounts are what the Account balance moves by. Whether a balance is covered by collateral or by credit is not a
question of this protocol.
-/

namespace XLN.CrossJ

/-! ## The ratio -/

/-- `HASHLADDER_MAX_FILL_RATIO`. -/
def R : Nat := 65535

/-- `WideMath.fill`, `chainProportional`: the part of `A` that ratio `r` pays, rounded down. -/
def fill (A r : Nat) : Nat := A * r / R

theorem fill_mono (A : Nat) {r q : Nat} (h : r ≤ q) : fill A r ≤ fill A q :=
  Nat.div_le_div_right (Nat.mul_le_mul_left A h)

theorem fill_zero (A : Nat) : fill A 0 = 0 := by simp [fill]

theorem fill_full (A : Nat) : fill A R = A := Nat.mul_div_cancel A (by decide)

/-! ## The hash ladder: why the hub discloses one ratio, and why anyone may publish it

A ratio is four hex digits, each with its own hash chain. A witness for digit `d` yields every digit below `d` by
hashing, and none above it (A3). -/

structure Witness where
  a : Nat
  b : Nat
  c : Nat
  d : Nat

def Witness.ratio (w : Witness) : Nat := w.a * 4096 + w.b * 256 + w.c * 16 + w.d

/-- Whoever holds `w` can also produce `v`. -/
def Witness.yields (w v : Witness) : Prop := v.a ≤ w.a ∧ v.b ≤ w.b ∧ v.c ≤ w.c ∧ v.d ≤ w.d

/-- What a holder of both witnesses knows: the higher digit of each chain. -/
def Witness.mix (w v : Witness) : Witness := ⟨max w.a v.a, max w.b v.b, max w.c v.c, max w.d v.d⟩

/-- One disclosed witness never becomes a higher ratio. -/
theorem one_witness_never_rises {w v : Witness} (h : w.yields v) : v.ratio ≤ w.ratio := by
  obtain ⟨ha, hb, hc, hd⟩ := h
  unfold Witness.ratio
  omega

/-- Two disclosed witnesses do: 0x0F00 and 0xF000 make 0xFF00. So the hub discloses one ratio per ladder, ever. -/
theorem two_witnesses_loses :
    ∃ w v : Witness, w.ratio < (w.mix v).ratio ∧ v.ratio < (w.mix v).ratio :=
  ⟨⟨0, 15, 0, 0⟩, ⟨15, 0, 0, 0⟩, by simp [Witness.ratio, Witness.mix]⟩

/-- `HashLadderRegistry.registerReveal`: a slot keeps the highest ratio. -/
def raise (slot r : Nat) : Nat := max slot r

/-- A stranger who publishes a lower ratio changes nothing: writing needs no authority. -/
theorem lower_reveal_is_harmless (slot r : Nat) (h : r ≤ slot) : raise slot r = slot := Nat.max_eq_left h

theorem raise_order (s a b : Nat) : raise (raise s a) b = raise (raise s b) a := by
  unfold raise
  omega

/-! ## Terms and runs -/

structure Terms where
  /-- What the user gives on Source and gets on Target at the full ratio. -/
  X : Nat
  Y : Nat
  /-- Last second the Source registry accepts a reveal. -/
  sourceDeadline : Nat
  /-- Target deadline minus Source deadline. -/
  gap : Nat
  /-- How long before the Source deadline the hub starts its claim on chain (`crossJSourceClaimAt`). -/
  lead : Nat
  /-- A1. -/
  M : Nat

def Terms.targetDeadline (t : Terms) : Nat := t.sourceDeadline + t.gap
def Terms.claimAt (t : Terms) : Nat := t.sourceDeadline - t.lead

/-- `crossJDeadlines` and `crossJSourceClaimAt` for an order that the user signed at `createdAt`. -/
def xln (X Y createdAt : Nat) : Terms :=
  { X, Y, sourceDeadline := createdAt + 3 * 86400, gap := 86400, lead := 86400, M := 86400 }

/-- The three conditions the theorems need. -/
structure Terms.Sound (t : Terms) : Prop where
  carry : t.M ≤ t.gap
  claim : t.M ≤ t.lead
  start : t.lead ≤ t.sourceDeadline

theorem xln_sound (X Y createdAt : Nat) : (xln X Y createdAt).Sound :=
  ⟨by simp [xln], by simp [xln], by simp only [xln]; omega⟩

inductive Reach {σ : Type} (step : σ → σ → Prop) (start : σ) : σ → Prop
  | refl : Reach step start start
  | next {a b : σ} : Reach step start a → step a b → Reach step start b

theorem Reach.invariant {σ : Type} {step : σ → σ → Prop} {start : σ} {P : σ → Prop}
    (h0 : P start) (hs : ∀ a b, P a → step a b → P b) {s : σ} (h : Reach step start s) : P s := by
  induction h with
  | refl => exact h0
  | next _ hstep ih => exact hs _ _ ih hstep

/-! ## The honest user against any hub -/

/-- One leg in the newest state the user has signed. The hub signed it first, because the hub proposes both legs, so
the user can prove it on chain (A2). `closed p`: `p` was paid and the lock is gone. -/
inductive Leg
  | idle
  | locked
  | closed (paid : Nat)

structure User where
  now : Nat
  src : Leg
  tgt : Leg
  /-- One of the two Accounts is in dispute: it signs nothing more, so the pair cannot commit either. -/
  disputed : Bool
  /-- Registry slots of this order on the two chains. -/
  rs : Nat
  rt : Nat
  /-- When the user could first see Source above Target. Read only while its Target is locked and `rt < rs`. -/
  since : Nat

def User.start : User := ⟨0, .idle, .idle, false, 0, 0, 0⟩

/-- The hub chooses every step but `carry`, in any order, with any numbers. The user's own rules are the guards:
both legs or neither, never after the Source deadline (`isCrossJOpeningLate`), and one ratio for both closes. -/
inductive UserStep (t : Terms) : User → User → Prop
  | openPair (s : User) : s.src = .idle → s.tgt = .idle → s.disputed = false → s.now ≤ t.sourceDeadline →
      UserStep t s { s with src := .locked, tgt := .locked, since := s.now }
  | closePair (s : User) (r e : Nat) : s.src = .locked → s.tgt = .locked → s.disputed = false →
      r ≤ R → e ≤ fill t.X r →
      UserStep t s { s with src := .closed e, tgt := .closed (fill t.Y r) }
  | dispute (s : User) : UserStep t s { s with disputed := true }
  | revealSource (s : User) (r : Nat) : s.now ≤ t.sourceDeadline → r ≤ R →
      UserStep t s { s with rs := raise s.rs r, since := if s.rt < s.rs then s.since else s.now }
  | revealTarget (s : User) (r : Nat) : s.now ≤ t.targetDeadline →
      UserStep t s { s with rt := raise s.rt r }
  /-- The user or its tower copies the Source reveal to Target. -/
  | carry (s : User) : s.now ≤ t.targetDeadline →
      UserStep t s { s with rt := raise s.rt s.rs }
  /-- A1: a reveal of an order the user has signed does not stay uncarried for longer than M. The user cannot carry
  what it does not know: the hub may publish before it offers the pair, and that reveal waits for nobody. -/
  | tick (s : User) : (s.tgt = .locked → s.rt < s.rs → s.now < s.since + t.M) →
      UserStep t s { s with now := s.now + 1 }

/-- What each chain moves once its deadline has passed. -/
def Leg.pays (amount slot : Nat) : Leg → Nat
  | .idle => 0
  | .locked => fill amount slot
  | .closed p => p

def User.pays (t : Terms) (s : User) : Nat := s.src.pays t.X s.rs
def User.gets (t : Terms) (s : User) : Nat := s.tgt.pays t.Y s.rt

def User.Inv (t : Terms) (s : User) : Prop :=
  ((s.src = .idle ∧ s.tgt = .idle) ∨ (s.src = .locked ∧ s.tgt = .locked) ∨
    ∃ r e, r ≤ R ∧ e ≤ fill t.X r ∧ s.src = .closed e ∧ s.tgt = .closed (fill t.Y r)) ∧
  s.rs ≤ R ∧
  (s.tgt = .locked → s.rt < s.rs → s.since ≤ t.sourceDeadline ∧ s.now ≤ s.since + t.M)

theorem User.inv_start (t : Terms) : User.start.Inv t :=
  ⟨.inl ⟨rfl, rfl⟩, Nat.zero_le _, fun h => nomatch h⟩

theorem User.inv_step (t : Terms) (a b : User) (inv : a.Inv t) (h : UserStep t a b) : b.Inv t := by
  obtain ⟨legs, bound, fresh⟩ := inv
  cases h with
  | openPair _ _ _ hn => exact ⟨.inr (.inl ⟨rfl, rfl⟩), bound, fun _ _ => ⟨hn, Nat.le_add_right _ _⟩⟩
  | closePair r e _ _ _ hr he => exact ⟨.inr (.inr ⟨r, e, hr, he, rfl, rfl⟩), bound, fun h => nomatch h⟩
  | dispute => exact ⟨legs, bound, fresh⟩
  | revealSource r hn hr =>
    refine ⟨legs, Nat.max_le.mpr ⟨bound, hr⟩, fun hl _ => ?_⟩
    show (if a.rt < a.rs then a.since else a.now) ≤ t.sourceDeadline ∧
      a.now ≤ (if a.rt < a.rs then a.since else a.now) + t.M
    by_cases hq : a.rt < a.rs
    · rw [ite_eq_left hq]; exact fresh hl hq
    · rw [ite_eq_right hq]; exact ⟨hn, Nat.le_add_right _ _⟩
  | revealTarget r _ =>
    exact ⟨legs, bound, fun hl h => fresh hl (Nat.lt_of_le_of_lt (Nat.le_max_left _ _) h)⟩
  | carry _ => exact ⟨legs, bound, fun _ h => absurd h (Nat.not_lt.mpr (Nat.le_max_right _ _))⟩
  | tick hg => exact ⟨legs, bound, fun hl h => ⟨(fresh hl h).1, hg hl h⟩⟩

/-- **The user never pays for something it does not get.** One ratio bounds both legs, whatever the hub does. -/
theorem user_safe (t : Terms) (sound : t.Sound) {s : User} (h : Reach (UserStep t) User.start s)
    (over : t.targetDeadline < s.now) :
    ∃ r, r ≤ R ∧ s.pays t ≤ fill t.X r ∧ fill t.Y r ≤ s.gets t := by
  obtain ⟨legs, bound, fresh⟩ := h.invariant (User.inv_start t) (User.inv_step t)
  rcases legs with ⟨hs, ht⟩ | ⟨hs, ht⟩ | ⟨r, e, hr, he, hs, ht⟩
  · refine ⟨0, Nat.zero_le _, ?_, ?_⟩
    · simp [User.pays, hs, Leg.pays]
    · simp [fill_zero]
  · have carried : s.rs ≤ s.rt := Nat.le_of_not_lt fun hlt => by
      have h1 := fresh ht hlt
      have h2 := sound.carry
      unfold Terms.targetDeadline at over
      omega
    refine ⟨s.rs, bound, ?_, ?_⟩
    · simp [User.pays, hs, Leg.pays]
    · simpa [User.gets, ht, Leg.pays] using fill_mono t.Y carried
  · refine ⟨r, hr, ?_, ?_⟩
    · simpa [User.pays, hs, Leg.pays] using he
    · simp [User.gets, ht, Leg.pays]

/-- A1 never asks for the impossible: whenever time waits for a carry, Target still accepts it. -/
theorem user_never_stuck (t : Terms) (sound : t.Sound) {s : User} (h : Reach (UserStep t) User.start s) :
    (s.tgt = .locked → s.rt < s.rs → s.now < s.since + t.M) ∨ s.now ≤ t.targetDeadline := by
  obtain ⟨_, _, fresh⟩ := h.invariant (User.inv_start t) (User.inv_step t)
  by_cases hq : s.tgt = .locked ∧ s.rt < s.rs
  · have h1 := fresh hq.1 hq.2
    have h2 := sound.carry
    right
    unfold Terms.targetDeadline
    omega
  · exact .inl fun hl h => absurd ⟨hl, h⟩ hq

/-- The rules are not vacuous: a swap at any ratio completes and pays both sides exactly. -/
theorem honest_swap (t : Terms) (r : Nat) (hr : r ≤ R) :
    ∃ s, Reach (UserStep t) User.start s ∧ s.pays t = fill t.X r ∧ s.gets t = fill t.Y r :=
  ⟨_, .next (.next .refl (.openPair _ rfl rfl rfl (Nat.zero_le _))) (.closePair _ r _ rfl rfl rfl hr (Nat.le_refl _)), rfl, rfl⟩

/-! ### Refused: the legs one after the other

Target is locked, then the user signs Source. The hub says nothing. The user cannot know whether the hub holds the
signature, gives the swap up and releases Target. The hub does hold it. -/

inductive SequentialStep (t : Terms) : User → User → Prop
  | same {a b : User} : UserStep t a b → SequentialStep t a b
  | lockTarget (s : User) : s.src = .idle → s.tgt = .idle → SequentialStep t s { s with tgt := .locked }
  /-- The signature leaves the user. From here the hub can use it, answered or not. -/
  | signSource (s : User) : s.src = .idle → s.tgt = .locked → SequentialStep t s { s with src := .locked }
  /-- No answer came, so the user gives the swap up. -/
  | releaseTarget (s : User) : s.tgt = .locked → SequentialStep t s { s with tgt := .closed 0 }

theorem ticks {t : Terms} {step : User → User → Prop} (sub : ∀ {a b}, UserStep t a b → step a b)
    {start s : User} (h : Reach step start s) (calm : ¬ (s.tgt = .locked ∧ s.rt < s.rs)) (n : Nat) :
    Reach step start { s with now := s.now + n } := by
  induction n with
  | zero => exact h
  | succ n ih => exact .next ih (sub (.tick _ fun hl hlt => absurd ⟨hl, hlt⟩ calm))

/-- For every choice of amounts and deadlines the user pays everything and gets nothing. -/
theorem sequential_legs_loses (t : Terms) :
    ∃ s, Reach (SequentialStep t) User.start s ∧ t.targetDeadline < s.now ∧ s.pays t = t.X ∧ s.gets t = 0 := by
  let signed : User := { User.start with src := .locked, tgt := .closed 0 }
  let revealed : User := { signed with rs := raise 0 R, since := 0 }
  let carried : User := { revealed with rt := raise 0 (raise 0 R) }
  have h1 : Reach (SequentialStep t) User.start signed :=
    .next (.next (.next .refl (.lockTarget _ rfl rfl)) (.signSource _ rfl rfl)) (.releaseTarget _ rfl)
  have h2 : Reach (SequentialStep t) User.start revealed :=
    .next h1 (.same (.revealSource signed R (Nat.zero_le _) (Nat.le_refl _)))
  have h3 : Reach (SequentialStep t) User.start carried := .next h2 (.same (.carry revealed (Nat.zero_le _)))
  refine ⟨_, ticks .same h3 (fun h => nomatch h.1) (t.targetDeadline + 1), ?_, ?_, rfl⟩
  · show t.targetDeadline < 0 + (t.targetDeadline + 1)
    omega
  · show fill t.X (raise 0 R) = t.X
    simp [raise, fill_full]

/-! ### Refused: less than M between the two deadlines

An hour lay between them once. The hub reveals in the last second of Source, and the copy is late on Target. -/

theorem short_gap_loses (X Y sourceDeadline lead M gap : Nat) (short : gap < M) :
    let t : Terms := { X, Y, sourceDeadline, gap, lead, M }
    ∃ s, Reach (UserStep t) User.start s ∧ t.targetDeadline < s.now ∧ s.pays t = X ∧ s.gets t = 0 := by
  intro t
  let opened : User := { User.start with src := .locked, tgt := .locked }
  let late : User := { opened with now := 0 + sourceDeadline }
  let revealed : User := { late with rs := raise 0 R, since := 0 + sourceDeadline }
  have h1 : Reach (UserStep t) User.start opened := .next .refl (.openPair _ rfl rfl rfl (Nat.zero_le _))
  have h2 : Reach (UserStep t) User.start late :=
    ticks (step := UserStep t) id h1 (fun h => Nat.lt_irrefl 0 h.2) sourceDeadline
  have h3 : Reach (UserStep t) User.start revealed :=
    .next h2 (.revealSource late R (by show 0 + sourceDeadline ≤ sourceDeadline; omega) (Nat.le_refl _))
  have h4 : ∀ n, n ≤ M → Reach (UserStep t) User.start { revealed with now := 0 + sourceDeadline + n } := by
    intro n
    induction n with
    | zero => exact fun _ => h3
    | succ n ih =>
      intro hn
      refine .next (ih (by omega)) (.tick _ fun _ _ => ?_)
      show 0 + sourceDeadline + n < 0 + sourceDeadline + M
      omega
  refine ⟨_, h4 M (Nat.le_refl _), ?_, ?_, ?_⟩
  · show sourceDeadline + gap < 0 + sourceDeadline + M
    omega
  · show fill X (raise 0 R) = X
    simp [raise, fill_full]
  · exact fill_zero Y

/-! ### Refused: a pair signed after the Source deadline

The code did this until December 2026. The hub publishes the reveal while the user is away and offers the pair only
once Target is over. Source pays the whole order, and nothing can be carried any more. -/

inductive LateOpenStep (t : Terms) : User → User → Prop
  | same {a b : User} : UserStep t a b → LateOpenStep t a b
  | openLate (s : User) : s.src = .idle → s.tgt = .idle →
      LateOpenStep t s { s with src := .locked, tgt := .locked, since := s.now }

theorem late_open_loses (t : Terms) :
    ∃ s, Reach (LateOpenStep t) User.start s ∧ t.targetDeadline < s.now ∧ s.pays t = t.X ∧ s.gets t = 0 := by
  let revealed : User := { User.start with rs := raise 0 R, since := 0 }
  have h1 : Reach (LateOpenStep t) User.start revealed :=
    .next .refl (.same (.revealSource User.start R (Nat.zero_le _) (Nat.le_refl _)))
  have h2 := ticks (step := LateOpenStep t) .same h1 (fun h => nomatch h.1) (t.targetDeadline + 1)
  refine ⟨_, .next h2 (.openLate _ rfl rfl), ?_, ?_, ?_⟩
  · show t.targetDeadline < 0 + (t.targetDeadline + 1)
    omega
  · show fill t.X (raise 0 R) = t.X
    simp [raise, fill_full]
  · exact fill_zero t.Y

/-! ## The honest hub against any user -/

/-- What the hub has signed and what it has back. While a pair is out without its answer, the user may hold it signed by
both and use either leg of it, or neither. -/
inductive Phase
  | idle
  | opening
  | opened
  | closing (r e : Nat)
  | closed (r e : Nat)

structure Hub where
  now : Nat
  phase : Phase
  /-- The ratio of the order, fixed once, when the order leaves the book. -/
  ratio : Option Nat
  /-- The highest ratio whose witness has left the hub. -/
  known : Nat
  rs : Nat
  rt : Nat

def Hub.start : Hub := ⟨0, .idle, none, 0, 0, 0⟩

/-- A filled order whose Source lock may still have to pay, not yet on chain. -/
def Hub.owes (s : Hub) : Prop :=
  ∃ r, s.ratio = some r ∧ s.rs < r ∧ (s.phase = .opened ∨ ∃ e, s.phase = .closing r e)

inductive HubStep (t : Terms) : Hub → Hub → Prop
  | openPair (s : Hub) : s.phase = .idle → HubStep t s { s with phase := .opening }
  /-- Both answers came. Only now does the order enter the book. -/
  | opened (s : Hub) : s.phase = .opening → HubStep t s { s with phase := .opened }
  | fix (s : Hub) (r : Nat) : s.phase = .opened → s.ratio = none → r ≤ R → s.now < t.claimAt →
      HubStep t s { s with ratio := some r }
  /-- A cancel pays nobody, so it has no deadline. -/
  | cancel (s : Hub) : s.phase = .opened → s.ratio = none → HubStep t s { s with ratio := some 0 }
  /-- The pair of closes carries the witness of `r`. `e` is the exact price, never above the ratio. -/
  | closePair (s : Hub) (r e : Nat) : s.phase = .opened → s.ratio = some r → e ≤ fill t.X r →
      HubStep t s { s with phase := .closing r e, known := max s.known r }
  | closed (s : Hub) (r e : Nat) : s.phase = .closing r e → HubStep t s { s with phase := .closed r e }
  /-- The hub publishes its own ratio on Source. -/
  | publish (s : Hub) (r : Nat) : s.ratio = some r → s.now ≤ t.sourceDeadline →
      HubStep t s { s with rs := raise s.rs r, known := max s.known r }
  /-- Anyone publishes what the disclosed witness yields (`one_witness_never_rises`). -/
  | anySource (s : Hub) (q : Nat) : q ≤ s.known → s.now ≤ t.sourceDeadline →
      HubStep t s { s with rs := raise s.rs q }
  | anyTarget (s : Hub) (q : Nat) : q ≤ s.known → s.now ≤ t.targetDeadline →
      HubStep t s { s with rt := raise s.rt q }
  /-- A1: the claim the hub sends at `claimAt` is on chain by `claimAt + M`. -/
  | tick (s : Hub) : (s.owes → s.now < t.claimAt + t.M) → HubStep t s { s with now := s.now + 1 }

/-- What Source may pay the hub. The user picks. -/
def Hub.received (t : Terms) (s : Hub) (p : Nat) : Prop :=
  match s.phase with
  | .idle => p = 0
  | .opening => p = 0 ∨ p = fill t.X s.rs
  | .opened => p = fill t.X s.rs
  | .closing _ e => p = fill t.X s.rs ∨ p = e
  | .closed _ e => p = e

/-- What Target may take from the hub. The user picks, independently of Source. -/
def Hub.paid (t : Terms) (s : Hub) (p : Nat) : Prop :=
  match s.phase with
  | .idle => p = 0
  | .opening => p = 0 ∨ p = fill t.Y s.rt
  | .opened => p = fill t.Y s.rt
  | .closing r _ => p = fill t.Y s.rt ∨ p = fill t.Y r
  | .closed r _ => p = fill t.Y r

def Hub.agreed (t : Terms) (s : Hub) : Nat :=
  match s.phase with
  | .idle | .opening => 0
  | .opened => fill t.X (s.ratio.getD 0)
  | .closing _ e | .closed _ e => e

def Hub.Inv (t : Terms) (s : Hub) : Prop :=
  s.known ≤ s.ratio.getD 0 ∧ s.rs ≤ s.known ∧ s.rt ≤ s.known ∧
  (match s.phase with
    | .idle | .opening => s.ratio = none
    | .opened => True
    | .closing r e | .closed r e => s.ratio = some r ∧ e ≤ fill t.X r) ∧
  (s.owes → s.now ≤ t.sourceDeadline)

theorem Hub.inv_start (t : Terms) : Hub.start.Inv t :=
  ⟨Nat.le_refl _, Nat.le_refl _, Nat.le_refl _, rfl, fun ⟨_, h, _⟩ => nomatch h⟩

theorem Hub.inv_step (t : Terms) (sound : t.Sound) (a b : Hub) (inv : a.Inv t) (h : HubStep t a b) : b.Inv t := by
  obtain ⟨hk, hs, ht, hp, ho⟩ := inv
  have lead := sound.claim
  have start := sound.start
  cases h with
  | openPair h1 =>
    rw [h1] at hp
    refine ⟨hk, hs, ht, hp, ?_⟩
    rintro ⟨r, hr, _⟩
    have hr' : a.ratio = some r := hr
    rw [hp] at hr'
    exact nomatch hr'
  | opened h1 =>
    rw [h1] at hp
    refine ⟨hk, hs, ht, trivial, ?_⟩
    rintro ⟨r, hr, _⟩
    have hr' : a.ratio = some r := hr
    rw [hp] at hr'
    exact nomatch hr'
  | fix r h1 h2 _ hn =>
    rw [h2] at hk
    have zero : a.known = 0 := Nat.le_zero.mp hk
    refine ⟨?_, hs, ht, ?_, fun _ => ?_⟩
    · show a.known ≤ r
      omega
    · show (match a.phase with
        | .idle | .opening => some r = none
        | .opened => True
        | .closing r' e | .closed r' e => some r = some r' ∧ e ≤ fill t.X r')
      rw [h1]; trivial
    · show a.now ≤ t.sourceDeadline
      unfold Terms.claimAt at hn
      omega
  | cancel h1 h2 =>
    rw [h2] at hk
    refine ⟨hk, hs, ht, ?_, ?_⟩
    · show (match a.phase with
        | .idle | .opening => some 0 = none
        | .opened => True
        | .closing r' e | .closed r' e => some 0 = some r' ∧ e ≤ fill t.X r')
      rw [h1]; trivial
    · rintro ⟨r, hr, hlt, _⟩
      have hr' : some 0 = some r := hr
      have hlt' : a.rs < r := hlt
      injection hr' with hr'
      omega
  | closePair r e h1 h2 he =>
    rw [h2] at hk
    have hk' : a.known ≤ r := hk
    refine ⟨?_, Nat.le_trans hs (Nat.le_max_left _ _), Nat.le_trans ht (Nat.le_max_left _ _), ⟨h2, he⟩, ?_⟩
    · show max a.known r ≤ a.ratio.getD 0
      rw [h2]
      exact Nat.max_le.mpr ⟨hk', Nat.le_refl _⟩
    · rintro ⟨q, hq, hlt, _⟩
      exact ho ⟨q, hq, hlt, .inl h1⟩
  | closed r e h1 =>
    rw [h1] at hp
    refine ⟨hk, hs, ht, hp, ?_⟩
    rintro ⟨q, _, _, hphase | ⟨_, hphase⟩⟩
    · exact nomatch hphase
    · exact nomatch hphase
  | publish r h1 _ =>
    rw [h1] at hk
    have hk' : a.known ≤ r := hk
    refine ⟨?_, ?_, Nat.le_trans ht (Nat.le_max_left _ _), hp, ?_⟩
    · show max a.known r ≤ a.ratio.getD 0
      rw [h1]
      exact Nat.max_le.mpr ⟨hk', Nat.le_refl _⟩
    · show max a.rs r ≤ max a.known r
      omega
    · rintro ⟨q, hq, hlt, _⟩
      have same : r = q := Option.some.inj (h1.symm.trans hq)
      have hlt' : max a.rs r < q := hlt
      omega
  | anySource q hq _ =>
    refine ⟨hk, Nat.max_le.mpr ⟨hs, hq⟩, ht, hp, ?_⟩
    rintro ⟨r, hr, hlt, hphase⟩
    exact ho ⟨r, hr, Nat.lt_of_le_of_lt (Nat.le_max_left _ _) hlt, hphase⟩
  | anyTarget q hq _ => exact ⟨hk, hs, Nat.max_le.mpr ⟨ht, hq⟩, hp, ho⟩
  | tick hg =>
    refine ⟨hk, hs, ht, hp, fun howes => ?_⟩
    have h1 := hg howes
    show a.now + 1 ≤ t.sourceDeadline
    unfold Terms.claimAt at h1
    omega

/-- **The hub never pays for something it does not get.** Whatever leg the user keeps back, Source pays the agreed
amount and Target takes at most the one disclosed ratio. -/
theorem hub_safe (t : Terms) (sound : t.Sound) {s : Hub} (h : Reach (HubStep t) Hub.start s)
    (over : t.sourceDeadline < s.now) {got paid : Nat} (hg : s.received t got) (hp : s.paid t paid) :
    s.agreed t ≤ got ∧ paid ≤ fill t.Y (s.ratio.getD 0) := by
  obtain ⟨hk, hs, ht, legs, ho⟩ := h.invariant (Hub.inv_start t) (Hub.inv_step t sound)
  have target : fill t.Y s.rt ≤ fill t.Y (s.ratio.getD 0) := fill_mono _ (Nat.le_trans ht hk)
  -- Past the deadline nothing is owed any more, so the slot holds the whole ratio.
  have landed : ∀ r, s.ratio = some r → (s.phase = .opened ∨ ∃ e, s.phase = .closing r e) → r ≤ s.rs :=
    fun r hr hphase => Nat.le_of_not_lt fun hlt => by
      have := ho ⟨r, hr, hlt, hphase⟩
      omega
  cases hphase : s.phase with
  | idle =>
    simp only [Hub.received, Hub.paid, Hub.agreed, hphase] at hg hp ⊢
    subst hg; subst hp
    exact ⟨Nat.le_refl _, Nat.zero_le _⟩
  | opening =>
    simp only [Hub.received, Hub.paid, Hub.agreed, hphase] at hg hp ⊢
    refine ⟨Nat.zero_le _, ?_⟩
    rcases hp with hp | hp <;> subst hp
    · exact Nat.zero_le _
    · exact target
  | opened =>
    simp only [Hub.received, Hub.paid, Hub.agreed, hphase] at hg hp ⊢
    subst hg; subst hp
    refine ⟨fill_mono _ ?_, target⟩
    cases hr : s.ratio with
    | none => exact Nat.zero_le _
    | some r => exact landed r hr (.inl hphase)
  | closing r e =>
    rw [hphase] at legs
    obtain ⟨hr, he⟩ := legs
    simp only [Hub.received, Hub.paid, Hub.agreed, hphase] at hg hp ⊢
    constructor
    · rcases hg with hg | hg <;> subst hg
      · exact Nat.le_trans he (fill_mono _ (landed r hr (.inr ⟨e, hphase⟩)))
      · exact Nat.le_refl _
    · rcases hp with hp | hp <;> subst hp
      · exact target
      · rw [hr]; exact Nat.le_refl _
  | closed r e =>
    rw [hphase] at legs
    obtain ⟨hr, _⟩ := legs
    simp only [Hub.received, Hub.paid, Hub.agreed, hphase] at hg hp ⊢
    subst hg; subst hp
    refine ⟨Nat.le_refl _, ?_⟩
    rw [hr]; exact Nat.le_refl _

/-- A1 never asks the hub for the impossible: whenever time waits for the claim, Source still accepts it. -/
theorem hub_never_stuck (t : Terms) (sound : t.Sound) {s : Hub} (h : Reach (HubStep t) Hub.start s) :
    s.owes → s.now ≤ t.sourceDeadline :=
  (h.invariant (Hub.inv_start t) (Hub.inv_step t sound)).2.2.2.2

/-! ### Refused: a claim that starts less than M before the Source deadline

The code did this until December 2026: the claim started in the middle of the window, with 12 hours left. The user
takes the witness from the close it never answers, is paid on Target, and the hub's claim is late on Source. -/

theorem late_claim_loses :
    let t : Terms := { X := 100, Y := 100, sourceDeadline := 4, gap := 2, lead := 1, M := 2 }
    ∃ s, Reach (HubStep t) Hub.start s ∧ t.sourceDeadline < s.now ∧ s.received t 0 ∧ s.paid t 100 := by
  intro t
  let closing : Hub := ⟨0, .closing R 100, some R, max 0 R, 0, 0⟩
  let taken : Hub := { closing with rt := raise 0 R }
  have h1 : Reach (HubStep t) Hub.start closing :=
    .next (.next (.next (.next .refl (.openPair _ rfl)) (.opened _ rfl))
      (.fix _ R rfl rfl (Nat.le_refl _) (by decide)))
      (.closePair _ R 100 rfl rfl (by decide))
  have h2 : Reach (HubStep t) Hub.start taken := .next h1 (.anyTarget closing R (by decide) (by decide))
  have h3 : ∀ n, n ≤ 5 → Reach (HubStep t) Hub.start { taken with now := 0 + n } := by
    intro n
    induction n with
    | zero => exact fun _ => h2
    | succ n ih =>
      intro hn
      refine .next (ih (by omega)) (.tick _ fun _ => ?_)
      show 0 + n < 4 - 1 + 2
      omega
  exact ⟨_, h3 5 (Nat.le_refl _), by decide, .inl (by decide), .inl (by decide)⟩

/-! ### Refused: a witness before both answers to the opening

The user keeps the Source answer back, so Source has no lock to pay the hub, and is paid on Target. -/

inductive EagerStep (t : Terms) : Hub → Hub → Prop
  | same {a b : Hub} : HubStep t a b → EagerStep t a b
  | reveal (s : Hub) (r : Nat) : s.phase = .opening → EagerStep t s { s with known := max s.known r }

theorem eager_reveal_loses (t : Terms) :
    ∃ s, Reach (EagerStep t) Hub.start s ∧ s.received t 0 ∧ s.paid t t.Y := by
  refine ⟨_, .next (.next (.next .refl (.same (.openPair _ rfl))) (.reveal _ R rfl))
    (.same (.anyTarget _ R (Nat.le_max_right _ _) (Nat.zero_le _))), .inl rfl, .inr ?_⟩
  show t.Y = fill t.Y (raise 0 R)
  simp [raise, fill_full]

/-! ## Axioms

Only what Lean itself is built on may appear here: no `sorryAx`, no axiom of ours. `check.sh` compares this list. -/

#print axioms user_safe
#print axioms user_never_stuck
#print axioms honest_swap
#print axioms hub_safe
#print axioms hub_never_stuck
#print axioms one_witness_never_rises
#print axioms two_witnesses_loses
#print axioms sequential_legs_loses
#print axioms short_gap_loses
#print axioms late_open_loses
#print axioms late_claim_loses
#print axioms eager_reveal_loses
#print axioms xln_sound

end XLN.CrossJ
