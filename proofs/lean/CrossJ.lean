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
  A1  Both parties are online: what an honest one has to send at time t is on its chain by t + M
      (M = RESPONSE_SECONDS, 24 h). Nobody answers for the user. A tower that may start a dispute could start it with an
      old state and give the user's money to the hub, so a cross-chain swap needs its user online.
  A2  In a dispute the newest state signed by both sides settles the Account, because the honest side answers in time.
  A3  Signatures and hashes cannot be forged.
Amounts are what the Account balance moves by. Whether a balance is covered by collateral or by credit is not a
question of this protocol.

An order has no term. No rule below compares the clock with the time of a signature: every window starts with the
dispute on its own chain.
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
  /-- How long after the start of the Source dispute a reveal still counts there. -/
  ws : Nat
  /-- How long after the start of the Target dispute that Account stays open. -/
  wt : Nat
  /-- A1. -/
  M : Nat

def xln (X Y : Nat) : Terms := { X, Y, ws := 86400, wt := 3 * 86400, M := 86400 }

/-- The two conditions the theorems need. -/
structure Terms.Sound (t : Terms) : Prop where
  claim : t.M ≤ t.ws
  carry : t.ws + 2 * t.M ≤ t.wt

theorem xln_sound (X Y : Nat) : (xln X Y).Sound := ⟨Nat.le_refl _, by simp only [xln]; omega⟩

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
  /-- When the dispute on each chain started. -/
  ds : Option Nat
  dt : Option Nat
  /-- What the registries of the two chains hold for this order in time. -/
  rs : Nat
  rt : Nat

def User.start : User := ⟨0, .idle, .idle, none, none, 0, 0⟩

/-- The Source dispute no longer counts a new reveal. -/
def User.over (t : Terms) (s : User) : Prop := ∃ a, s.ds = some a ∧ a + t.ws < s.now

/-- The hub chooses every step but `carry`, in any order, with any numbers. The user's own rules are the guards: both
legs or neither, one ratio for both closes, no opening while it knows of a dispute, and the two answers in `tick`. -/
inductive UserStep (t : Terms) : User → User → Prop
  | openPair (s : User) : s.src = .idle → s.tgt = .idle → (∀ b, s.dt = some b → s.now ≤ b + t.M) →
      UserStep t s { s with src := .locked, tgt := .locked }
  | closePair (s : User) (r e : Nat) : s.src = .locked → s.tgt = .locked → r ≤ R → e ≤ fill t.X r →
      UserStep t s { s with src := .closed e, tgt := .closed (fill t.Y r) }
  /-- Either side may start either dispute at any moment. -/
  | disputeSource (s : User) : s.ds = none → UserStep t s { s with ds := some s.now }
  | disputeTarget (s : User) : s.dt = none → UserStep t s { s with dt := some s.now }
  | revealSource (s : User) (r : Nat) : (∀ a, s.ds = some a → s.now ≤ a + t.ws) → r ≤ R →
      UserStep t s { s with rs := raise s.rs r }
  /-- A reveal on Target counts whenever it comes before the Account is settled. -/
  | revealTarget (s : User) (r : Nat) : UserStep t s { s with rt := raise s.rt r }
  /-- The user copies the Source reveal to Target. -/
  | carry (s : User) : UserStep t s { s with rt := raise s.rt s.rs }
  | settleSource (s : User) : s.src = .locked → s.over t →
      UserStep t s { s with src := .closed (fill t.X s.rs) }
  | settleTarget (s : User) (b : Nat) : s.tgt = .locked → s.dt = some b → b + t.wt < s.now →
      UserStep t s { s with tgt := .closed (fill t.Y s.rt) }
  /-- A1, twice: a dispute on Target is answered with a dispute on Source within M. The Source window is then over by
  `b + M + ws`, no reveal can count there any more, and one copy to Target within the next M settles the order. -/
  | tick (s : User) : (s.tgt = .locked → s.rt < s.rs → ∀ b, s.dt = some b → s.now < b + t.ws + 2 * t.M) →
      (s.src = .locked → s.ds = none → ∀ b, s.dt = some b → s.now < b + t.M) →
      UserStep t s { s with now := s.now + 1 }

/-- Which legs are possible together. Once a chain has settled one of them, the Source window is over. -/
def User.legs (t : Terms) (s : User) : Prop :=
  (s.src = .idle ∧ s.tgt = .idle) ∨
  (∃ r e, r ≤ R ∧ e ≤ fill t.X r ∧ s.src = .closed e ∧ s.tgt = .closed (fill t.Y r)) ∨
  ((s.src = .locked ∨ (s.src = .closed (fill t.X s.rs) ∧ s.over t)) ∧
    (s.tgt = .locked ∨ ∃ g, s.tgt = .closed g ∧ fill t.Y s.rs ≤ g ∧ s.over t))

structure User.Inv (t : Terms) (s : User) : Prop where
  legs : s.legs t
  bound : s.rs ≤ R
  past : ∀ a, s.ds = some a → a ≤ s.now
  answer : s.src = .locked → s.ds = none → ∀ b, s.dt = some b → s.now ≤ b + t.M
  order : s.tgt = .locked → ∀ a b, s.ds = some a → s.dt = some b → a ≤ b + t.M
  copied : s.tgt = .locked → s.rt < s.rs → ∀ b, s.dt = some b → s.now ≤ b + t.ws + 2 * t.M

theorem User.inv_start (t : Terms) : User.start.Inv t where
  legs := .inl ⟨rfl, rfl⟩
  bound := Nat.zero_le _
  past := fun _ h => nomatch h
  answer := fun h => nomatch h
  order := fun h => nomatch h
  copied := fun h => nomatch h

theorem User.inv_step (t : Terms) (sound : t.Sound) (a b : User) (inv : a.Inv t) (h : UserStep t a b) : b.Inv t := by
  obtain ⟨legs, bound, past, answer, order, copied⟩ := inv
  have carry := sound.carry
  have claim := sound.claim
  cases h with
  | openPair hs ht hd =>
    refine ⟨.inr (.inr ⟨.inl rfl, .inl rfl⟩), bound, past, fun _ _ => hd, ?_, ?_⟩
    · intro _ x y hx hy
      have := past x hx
      have := hd y hy
      omega
    · intro _ _ y hy
      have := hd y hy
      show a.now ≤ y + t.ws + 2 * t.M
      omega
  | closePair r e _ _ hr he =>
    exact ⟨.inr (.inl ⟨r, e, hr, he, rfl, rfl⟩), bound, past, (nomatch ·), (nomatch ·), (nomatch ·)⟩
  | disputeSource hn =>
    have notOver : ¬ a.over t := fun ⟨x, hx, _⟩ => by rw [hn] at hx; exact nomatch hx
    have legs' : (a.src = .idle ∧ a.tgt = .idle) ∨
        (∃ r e, r ≤ R ∧ e ≤ fill t.X r ∧ a.src = .closed e ∧ a.tgt = .closed (fill t.Y r)) ∨
        (a.src = .locked ∧ a.tgt = .locked) := by
      rcases legs with h | h | ⟨h1, h2⟩
      · exact .inl h
      · exact .inr (.inl h)
      · rcases h1 with h1 | ⟨_, h1⟩
        · rcases h2 with h2 | ⟨_, _, _, h2⟩
          · exact .inr (.inr ⟨h1, h2⟩)
          · exact absurd h2 notOver
        · exact absurd h1 notOver
    refine ⟨?_, bound, ?_, fun _ h => (nomatch h), ?_, copied⟩
    · rcases legs' with h | h | ⟨h1, h2⟩
      · exact .inl h
      · exact .inr (.inl h)
      · exact .inr (.inr ⟨.inl h1, .inl h2⟩)
    · intro x hx
      have hx : a.now = x := Option.some.inj hx
      show x ≤ a.now
      omega
    · intro ht x y hx hy
      have hx : a.now = x := Option.some.inj hx
      have ht : a.tgt = .locked := ht
      have hs : a.src = .locked := by
        rcases legs' with ⟨_, h⟩ | ⟨_, _, _, _, _, h⟩ | ⟨h, _⟩
        · rw [ht] at h; exact nomatch h
        · rw [ht] at h; exact nomatch h
        · exact h
      have := answer hs hn y hy
      omega
  | disputeTarget hn =>
    refine ⟨legs, bound, past, ?_, ?_, ?_⟩
    · intro _ _ y hy
      have hy : a.now = y := Option.some.inj hy
      show a.now ≤ y + t.M
      omega
    · intro _ x y hx hy
      have hy : a.now = y := Option.some.inj hy
      have := past x hx
      omega
    · intro _ _ y hy
      have hy : a.now = y := Option.some.inj hy
      show a.now ≤ y + t.ws + 2 * t.M
      omega
  | revealSource r hw hr =>
    have notOver : ¬ a.over t := fun ⟨x, hx, hlt⟩ => by have := hw x hx; omega
    refine ⟨?_, Nat.max_le.mpr ⟨bound, hr⟩, past, answer, order, ?_⟩
    · rcases legs with h | h | ⟨h1, h2⟩
      · exact .inl h
      · exact .inr (.inl h)
      · refine .inr (.inr ⟨?_, ?_⟩)
        · rcases h1 with h1 | ⟨_, h1⟩
          · exact .inl h1
          · exact absurd h1 notOver
        · rcases h2 with h2 | ⟨_, _, _, h2⟩
          · exact .inl h2
          · exact absurd h2 notOver
    · intro ht _ y hy
      have ht : a.tgt = .locked := ht
      show a.now ≤ y + t.ws + 2 * t.M
      cases hd : a.ds with
      | some x =>
        have := hw x hd
        have := order ht x y hd hy
        omega
      | none =>
        have hs : a.src = .locked := by
          rcases legs with ⟨_, h⟩ | ⟨_, _, _, _, _, h⟩ | ⟨h | ⟨_, h⟩, _⟩
          · rw [ht] at h; exact nomatch h
          · rw [ht] at h; exact nomatch h
          · exact h
          · exact absurd h notOver
        have := answer hs hd y hy
        omega
  | revealTarget r =>
    exact ⟨legs, bound, past, answer, order,
      fun ht hlt => copied ht (Nat.lt_of_le_of_lt (Nat.le_max_left _ _) hlt)⟩
  | carry =>
    exact ⟨legs, bound, past, answer, order, fun _ hlt => absurd hlt (Nat.not_lt.mpr (Nat.le_max_right _ _))⟩
  | settleSource hs hover =>
    refine ⟨?_, bound, past, (nomatch ·), order, copied⟩
    rcases legs with ⟨h, _⟩ | ⟨_, _, _, _, h, _⟩ | ⟨_, h2⟩
    · rw [hs] at h; exact nomatch h
    · rw [hs] at h; exact nomatch h
    · exact .inr (.inr ⟨.inr ⟨rfl, hover⟩, h2⟩)
  | settleTarget y ht hy hlate =>
    refine ⟨?_, bound, past, answer, (nomatch ·), (nomatch ·)⟩
    have carried : a.rs ≤ a.rt := Nat.le_of_not_lt fun hlt => by
      have := copied ht hlt y hy
      omega
    rcases legs with ⟨_, h⟩ | ⟨_, _, _, _, _, h⟩ | ⟨h1, _⟩
    · rw [ht] at h; exact nomatch h
    · rw [ht] at h; exact nomatch h
    · have hover : a.over t := by
        rcases h1 with h1 | ⟨_, h1⟩
        · cases hd : a.ds with
          | none =>
            have := answer h1 hd y hy
            omega
          | some x =>
            have := order ht x y hd hy
            exact ⟨x, hd, by omega⟩
        · exact h1
      exact .inr (.inr ⟨h1, .inr ⟨_, rfl, fill_mono t.Y carried, hover⟩⟩)
  | tick h1 h2 =>
    have later : a.over t → ({ a with now := a.now + 1 } : User).over t :=
      fun ⟨x, hx, hlt⟩ => ⟨x, hx, Nat.lt_succ_of_lt hlt⟩
    refine ⟨?_, bound, fun x hx => Nat.le_succ_of_le (past x hx), fun hs hd y hy => h2 hs hd y hy, order,
      fun ht hlt y hy => h1 ht hlt y hy⟩
    · rcases legs with h | h | ⟨hs, ht⟩
      · exact .inl h
      · exact .inr (.inl h)
      · refine .inr (.inr ⟨?_, ?_⟩)
        · rcases hs with hs | ⟨hs, ho⟩
          · exact .inl hs
          · exact .inr ⟨hs, later ho⟩
        · rcases ht with ht | ⟨g, ht, hg, ho⟩
          · exact .inl ht
          · exact .inr ⟨g, ht, hg, later ho⟩

/-- **The user never pays for something it does not get.** However the two legs ended, on chain or off, one ratio bounds
both of them, whatever the hub did and whenever it did it. -/
theorem user_safe (t : Terms) (sound : t.Sound) {s : User} (h : Reach (UserStep t) User.start s) {paid got : Nat}
    (hs : s.src = .closed paid) (ht : s.tgt = .closed got) :
    ∃ r, r ≤ R ∧ paid ≤ fill t.X r ∧ fill t.Y r ≤ got := by
  obtain ⟨legs, bound, _⟩ := h.invariant (User.inv_start t) (User.inv_step t sound)
  rcases legs with ⟨h1, _⟩ | ⟨r, e, hr, he, h1, h2⟩ | ⟨h1, h2⟩
  · rw [hs] at h1; exact nomatch h1
  · rw [hs] at h1; rw [ht] at h2
    injection h1 with h1; injection h2 with h2
    exact ⟨r, hr, by omega, by omega⟩
  · refine ⟨s.rs, bound, ?_, ?_⟩
    · rcases h1 with h1 | ⟨h1, _⟩ <;> rw [hs] at h1
      · exact nomatch h1
      · injection h1 with h1; omega
    · rcases h2 with h2 | ⟨g, h2, hg, _⟩ <;> rw [ht] at h2
      · exact nomatch h2
      · injection h2 with h2; omega

/-- Time passes while the user has nothing to answer. -/
theorem ticks {t : Terms} {step : User → User → Prop} (sub : ∀ {a b}, UserStep t a b → step a b) {start s : User}
    (h : Reach step start s) (carried : s.tgt = .locked → ¬ s.rt < s.rs)
    (answered : s.src = .locked → s.ds = none → s.dt = none) (n : Nat) :
    Reach step start { s with now := s.now + n } := by
  induction n with
  | zero => exact h
  | succ n ih =>
    refine .next ih (sub (.tick _ (fun hl hlt => absurd hlt (carried hl)) fun hs hd b hb => ?_))
    have hb : s.dt = some b := hb
    rw [answered hs hd] at hb
    exact nomatch hb

def User.opened : User := { User.start with src := .locked, tgt := .locked }

theorem opened_reach (t : Terms) : Reach (UserStep t) User.start User.opened :=
  .next .refl (.openPair _ rfl rfl fun _ h => nomatch h)

/-- **An order never expires.** After any time `n` it still closes at any ratio and pays both sides exactly. -/
theorem order_never_expires (t : Terms) (n r : Nat) (hr : r ≤ R) :
    ∃ s, Reach (UserStep t) User.start s ∧ s.now = 0 + n ∧
      s.src = .closed (fill t.X r) ∧ s.tgt = .closed (fill t.Y r) :=
  ⟨_, .next (ticks id (opened_reach t) (fun _ => Nat.lt_irrefl 0) (fun _ _ => rfl) n)
    (.closePair _ r _ rfl rfl hr (Nat.le_refl _)), rfl, rfl, rfl⟩

/-- **A silent hub holds nobody.** The user leaves at any time `n`, pays nothing, and has both Accounts back after the
longer window. -/
theorem user_can_leave (t : Terms) (sound : t.Sound) (n : Nat) :
    ∃ s, Reach (UserStep t) User.start s ∧ s.now = 0 + n + (t.wt + 1) ∧ s.src = .closed 0 ∧ s.tgt = .closed 0 := by
  have carry := sound.carry
  let left : User := { User.opened with now := 0 + n, ds := some (0 + n), dt := some (0 + n) }
  have h1 : Reach (UserStep t) User.start left :=
    .next (.next (ticks id (opened_reach t) (fun _ => Nat.lt_irrefl 0) (fun _ _ => rfl) n)
      (.disputeSource _ rfl)) (.disputeTarget _ rfl)
  have h2 := ticks id h1 (fun _ => Nat.lt_irrefl 0) (fun _ h => nomatch h) (t.wt + 1)
  refine ⟨_, .next (.next h2 (.settleSource _ rfl ⟨0 + n, rfl, ?_⟩)) (.settleTarget _ (0 + n) rfl rfl ?_), rfl, ?_, ?_⟩
  · show 0 + n + t.ws < 0 + n + (t.wt + 1)
    omega
  · show 0 + n + t.wt < 0 + n + (t.wt + 1)
    omega
  · show Leg.closed (fill t.X 0) = .closed 0
    rw [fill_zero]
  · show Leg.closed (fill t.Y 0) = .closed 0
    rw [fill_zero]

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

/-- For every choice of amounts and windows the user pays everything and gets nothing. -/
theorem sequential_legs_loses (t : Terms) :
    ∃ s, Reach (SequentialStep t) User.start s ∧ s.src = .closed t.X ∧ s.tgt = .closed 0 := by
  let signed : User := { User.start with src := .locked, tgt := .closed 0 }
  let claimed : User := { signed with ds := some 0, rs := raise 0 R }
  have h1 : Reach (SequentialStep t) User.start signed :=
    .next (.next (.next .refl (.lockTarget _ rfl rfl)) (.signSource _ rfl rfl)) (.releaseTarget _ rfl)
  have h2 : Reach (SequentialStep t) User.start claimed :=
    .next (.next h1 (.same (.disputeSource _ rfl)))
      (.same (.revealSource { signed with ds := some 0 } R (fun _ _ => Nat.zero_le _) (Nat.le_refl _)))
  have h3 := ticks .same h2 (fun h => nomatch h) (fun _ h => nomatch h) (t.ws + 1)
  refine ⟨_, .next h3 (.same (.settleSource _ rfl ⟨0, rfl, ?_⟩)), ?_, rfl⟩
  · show 0 + t.ws < 0 + (t.ws + 1)
    omega
  · show Leg.closed (fill t.X (raise 0 R)) = .closed t.X
    simp [raise, fill_full]

/-! ### Refused: a Target window shorter than the Source window and two answers

The hub disputes Target first. The user answers on Source as late as it may, the hub reveals there in the last second,
and Target settles before the copy arrives. -/

theorem short_target_window_loses (X Y ws wt M : Nat) (short : wt < ws + 2 * M) (long : M + ws ≤ wt) :
    let t : Terms := { X, Y, ws, wt, M }
    ∃ s, Reach (UserStep t) User.start s ∧ s.src = .closed X ∧ s.tgt = .closed 0 := by
  intro t
  let waiting : User := { User.opened with dt := some 0 }
  let answered : User := { waiting with now := 0 + M, ds := some (0 + M) }
  let revealed : User := { answered with now := 0 + M + ws, rs := raise 0 R }
  have h1 : ∀ n, n ≤ M → Reach (UserStep t) User.start { waiting with now := 0 + n } := by
    intro n
    induction n with
    | zero => exact fun _ => .next (opened_reach t) (.disputeTarget _ rfl)
    | succ n ih =>
      intro hn
      refine .next (ih (by omega)) (.tick _ (fun _ h => absurd h (Nat.lt_irrefl 0)) fun _ _ b hb => ?_)
      have hb : 0 = b := Option.some.inj hb
      show 0 + n < b + M
      omega
  have h2 : Reach (UserStep t) User.start answered := .next (h1 M (Nat.le_refl _)) (.disputeSource _ rfl)
  have h3 := ticks (step := UserStep t) id h2 (fun _ => Nat.lt_irrefl 0) (fun _ h => nomatch h) ws
  have h4 : Reach (UserStep t) User.start revealed := by
    refine .next h3 (.revealSource { answered with now := 0 + M + ws } R (fun a ha => ?_) (Nat.le_refl _))
    have ha : 0 + M = a := Option.some.inj ha
    show 0 + M + ws ≤ a + ws
    omega
  have h5 : ∀ n, n ≤ M → Reach (UserStep t) User.start { revealed with now := 0 + M + ws + n } := by
    intro n
    induction n with
    | zero => exact fun _ => h4
    | succ n ih =>
      intro hn
      refine .next (ih (by omega)) (.tick _ (fun _ _ b hb => ?_) fun _ h => nomatch h)
      have hb : 0 = b := Option.some.inj hb
      show 0 + M + ws + n < b + ws + 2 * M
      omega
  have h6 := h5 M (Nat.le_refl _)
  have h7 : Reach (UserStep t) User.start { revealed with now := 0 + M + ws + M, tgt := .closed (fill Y 0) } := by
    refine .next h6 (.settleTarget _ 0 rfl rfl ?_)
    show 0 + wt < 0 + M + ws + M
    omega
  have h8 : Reach (UserStep t) User.start
      { revealed with now := 0 + M + ws + M, tgt := .closed (fill Y 0), src := .closed (fill X (raise 0 R)) } := by
    refine .next h7 (.settleSource _ rfl ⟨0 + M, rfl, ?_⟩)
    show 0 + M + ws < 0 + M + ws + M
    omega
  refine ⟨_, h8, ?_, ?_⟩
  · show Leg.closed (fill X (raise 0 R)) = .closed X
    simp [raise, fill_full]
  · show Leg.closed (fill Y 0) = .closed 0
    rw [fill_zero]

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
  /-- When the dispute on Source started. -/
  ds : Option Nat
  /-- The ratio of the order, fixed once, when the order leaves the book. -/
  ratio : Option Nat
  /-- The highest ratio whose witness has left the hub. -/
  known : Nat
  rs : Nat
  rt : Nat

def Hub.start : Hub := ⟨0, .idle, none, none, 0, 0, 0⟩

/-- A filled order whose Source lock may still have to pay, not yet on chain. -/
def Hub.owes (s : Hub) : Prop :=
  ∃ r, s.ratio = some r ∧ s.rs < r ∧ (s.phase = .opened ∨ ∃ e, s.phase = .closing r e)

inductive HubStep (t : Terms) : Hub → Hub → Prop
  | openPair (s : Hub) : s.phase = .idle → HubStep t s { s with phase := .opening }
  /-- Both answers came. Only now does the order enter the book. -/
  | opened (s : Hub) : s.phase = .opening → HubStep t s { s with phase := .opened }
  /-- The order may trade until the hub sees a dispute on Source. -/
  | fix (s : Hub) (r : Nat) : s.phase = .opened → s.ratio = none → r ≤ R →
      (∀ a, s.ds = some a → s.now ≤ a + t.M) → HubStep t s { s with ratio := some r }
  /-- A cancel pays nobody. -/
  | cancel (s : Hub) : s.phase = .opened → s.ratio = none → HubStep t s { s with ratio := some 0 }
  /-- The pair of closes carries the witness of `r`. `e` is the exact price, never above the ratio. -/
  | closePair (s : Hub) (r e : Nat) : s.phase = .opened → s.ratio = some r → e ≤ fill t.X r →
      HubStep t s { s with phase := .closing r e, known := max s.known r }
  | closed (s : Hub) (r e : Nat) : s.phase = .closing r e → HubStep t s { s with phase := .closed r e }
  | disputeSource (s : Hub) : s.ds = none → HubStep t s { s with ds := some s.now }
  /-- The hub publishes its own ratio on Source. -/
  | publish (s : Hub) (r : Nat) : s.ratio = some r → (∀ a, s.ds = some a → s.now ≤ a + t.ws) →
      HubStep t s { s with rs := raise s.rs r, known := max s.known r }
  /-- Anyone publishes what the disclosed witness yields (`one_witness_never_rises`). -/
  | anySource (s : Hub) (q : Nat) : q ≤ s.known → HubStep t s { s with rs := raise s.rs q }
  | anyTarget (s : Hub) (q : Nat) : q ≤ s.known → HubStep t s { s with rt := raise s.rt q }
  /-- A1: a dispute on Source gets the hub's claim within M. -/
  | tick (s : Hub) : (s.owes → ∀ a, s.ds = some a → s.now < a + t.M) → HubStep t s { s with now := s.now + 1 }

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
  (s.owes → ∀ a, s.ds = some a → s.now ≤ a + t.M)

theorem Hub.inv_start (t : Terms) : Hub.start.Inv t :=
  ⟨Nat.le_refl _, Nat.le_refl _, Nat.le_refl _, rfl, fun ⟨_, h, _⟩ => nomatch h⟩

theorem Hub.inv_step (t : Terms) (a b : Hub) (inv : a.Inv t) (h : HubStep t a b) : b.Inv t := by
  obtain ⟨hk, hs, ht, hp, ho⟩ := inv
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
    · exact hn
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
  | disputeSource _ =>
    refine ⟨hk, hs, ht, hp, fun _ x hx => ?_⟩
    have hx : a.now = x := Option.some.inj hx
    show a.now ≤ x + t.M
    omega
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
  | anySource q hq =>
    refine ⟨hk, Nat.max_le.mpr ⟨hs, hq⟩, ht, hp, ?_⟩
    rintro ⟨r, hr, hlt, hphase⟩
    exact ho ⟨r, hr, Nat.lt_of_le_of_lt (Nat.le_max_left _ _) hlt, hphase⟩
  | anyTarget q hq => exact ⟨hk, hs, Nat.max_le.mpr ⟨ht, hq⟩, hp, ho⟩
  | tick hg => exact ⟨hk, hs, ht, hp, fun howes x hx => hg howes x hx⟩

/-- **The hub never pays for something it does not get.** Whatever leg the user keeps back, Source pays the agreed
amount and Target takes at most the one disclosed ratio. Until a dispute starts on Source, the hub can still claim there,
however long ago the order was signed. -/
theorem hub_safe (t : Terms) (sound : t.Sound) {s : Hub} (h : Reach (HubStep t) Hub.start s)
    {a : Nat} (dispute : s.ds = some a) (over : a + t.ws < s.now) {got paid : Nat} (hg : s.received t got) (hp : s.paid t paid) :
    s.agreed t ≤ got ∧ paid ≤ fill t.Y (s.ratio.getD 0) := by
  obtain ⟨hk, hs, ht, legs, ho⟩ := h.invariant (Hub.inv_start t) (Hub.inv_step t)
  have target : fill t.Y s.rt ≤ fill t.Y (s.ratio.getD 0) := fill_mono _ (Nat.le_trans ht hk)
  -- Past the Source window nothing is owed any more, so the slot holds the whole ratio.
  have landed : ∀ r, s.ratio = some r → (s.phase = .opened ∨ ∃ e, s.phase = .closing r e) → r ≤ s.rs :=
    fun r hr hphase => Nat.le_of_not_lt fun hlt => by
      have := ho ⟨r, hr, hlt, hphase⟩ a dispute
      have := sound.claim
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

/-! ### Refused: a Source window shorter than one answer

The user keeps the close it was offered, is paid on Target with its witness, and disputes Source with the state before
the close. The hub's claim comes too late. -/

theorem short_source_window_loses :
    let t : Terms := { X := 100, Y := 100, ws := 1, wt := 9, M := 2 }
    ∃ s, Reach (HubStep t) Hub.start s ∧ s.ds = some 0 ∧ 0 + t.ws < s.now ∧ s.received t 0 ∧ s.paid t 100 := by
  intro t
  let closing : Hub := ⟨0, .closing R 100, none, some R, max 0 R, 0, 0⟩
  let taken : Hub := { closing with rt := raise 0 R, ds := some 0 }
  have h1 : Reach (HubStep t) Hub.start closing :=
    .next (.next (.next (.next .refl (.openPair _ rfl)) (.opened _ rfl))
      (.fix _ R rfl rfl (Nat.le_refl _) (fun _ h => nomatch h)))
      (.closePair _ R 100 rfl rfl (by decide))
  have h2 : Reach (HubStep t) Hub.start taken :=
    .next (.next h1 (.anyTarget closing R (by decide))) (.disputeSource _ rfl)
  have h3 : ∀ n, n ≤ 2 → Reach (HubStep t) Hub.start { taken with now := 0 + n } := by
    intro n
    induction n with
    | zero => exact fun _ => h2
    | succ n ih =>
      intro hn
      refine .next (ih (by omega)) (.tick _ fun _ a ha => ?_)
      have ha : 0 = a := Option.some.inj ha
      show 0 + n < a + 2
      omega
  exact ⟨_, h3 2 (Nat.le_refl _), rfl, by decide, .inl (by decide), .inl (by decide)⟩

/-! ### Refused: a witness before both answers to the opening

The user keeps the Source answer back, so Source has no lock to pay the hub, and is paid on Target. -/

inductive EagerStep (t : Terms) : Hub → Hub → Prop
  | same {a b : Hub} : HubStep t a b → EagerStep t a b
  | reveal (s : Hub) (r : Nat) : s.phase = .opening → EagerStep t s { s with known := max s.known r }

theorem eager_reveal_loses (t : Terms) :
    ∃ s, Reach (EagerStep t) Hub.start s ∧ s.received t 0 ∧ s.paid t t.Y := by
  refine ⟨_, .next (.next (.next .refl (.same (.openPair _ rfl))) (.reveal _ R rfl))
    (.same (.anyTarget _ R (Nat.le_max_right _ _))), .inl rfl, .inr ?_⟩
  show t.Y = fill t.Y (raise 0 R)
  simp [raise, fill_full]

/-! ## Axioms

Only what Lean itself is built on may appear here: no `sorryAx`, no axiom of ours. `check.sh` compares this list. -/

#print axioms user_safe
#print axioms order_never_expires
#print axioms user_can_leave
#print axioms hub_safe
#print axioms one_witness_never_rises
#print axioms two_witnesses_loses
#print axioms sequential_legs_loses
#print axioms short_target_window_loses
#print axioms short_source_window_loses
#print axioms eager_reveal_loses
#print axioms xln_sound

end XLN.CrossJ
