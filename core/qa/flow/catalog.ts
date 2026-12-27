/**
 * The one list of what a person does with xln and which browser tests prove it.
 * A test is a spec file or `file::exact title`.
 */

/** What the person does and what xln does in answer, in order: three to six plain sentences. */
type Story = readonly [string, string, string, string?, string?, string?];

export type Flow = Readonly<{ id: string; name: string; story: Story; tests: readonly [string, ...string[]] }>;
type FlowGroup = Readonly<{ id: string; name: string; flows: readonly Flow[] }>;

const flow = (id: string, name: string, story: Story, tests: Flow['tests']): Flow => ({ id, name, story, tests });

export const FLOW_GROUPS: readonly FlowGroup[] = [
  { id: 'start', name: 'Start and restore a wallet', flows: [
    flow('create', 'Create a wallet', [
      'You choose a name and a passphrase, and this browser computes your keys without sending them anywhere.',
      'Or it shows you 12 or 24 random words once, and opens only after you type three of them back from your paper.',
      'The wallet starts its own Runtime and saves its state in this browser, without touching the chain.',
      'It shows “Not backed up” until you download the encrypted backup file and it has checked that very file.',
      'It refuses a damaged backup file, and shows the recovery phrase only after the right passphrase.',
      'If the site moves to another network, you save a backup first, then clear the old data yourself, and your keys stay.',
    ], ['ui/tests/e2e-wallet-entry.spec.ts', 'ui/tests/e2e-wallet-setup.spec.ts', 'ui/tests/e2e-recovery-words.spec.ts']),
    flow('reopen', 'Close the wallet and open it again', [
      'You have test money in an Account with a hub, and you reload the page.',
      'The Runtime reads its last saved state from this browser and replays the frames saved after it.',
      'Every Account comes back at the same signed frame with the same balance.',
      'The hub sends no new money, and the chain gets no transaction.',
    ], ['ui/tests/e2e-demo-sync.spec.ts', 'ui/tests/e2e-recovery.spec.ts',
        'tests/e2e/runtime/e2e-runtime-persistence.spec.ts']),
    flow('release-build', 'Use the release build from first import to restore', [
      'You type a recovery phrase into the build that real users get, and it opens an Account with a hub.',
      'The faucet sends gas and 100 USDC on the chain, and one more transaction moves them into the Account.',
      'You pay another hub 25 USDC through signed Account frames, without the chain.',
      'You open an Account with a second hub and give it 50 USDC of credit, and both sides sign.',
      'On a new device the encrypted backup file and the phrase bring back both Accounts and the exact balance.',
    ], ['ui/tests/e2e-production-wallet.spec.ts']),
    flow('live-walk', 'Walk through the wallet as a new person', [
      'You register with a name and a hub, keep the automatic protection and take no backup tower.',
      'You get 100 test USDC and pay 1 USDC to a friend who has just registered too.',
      'You swap USDC to WETH, then USDC and WETH to the other network, and the WETH back.',
      'Every swap ends: the new balance is there and no order is left waiting.',
      'After a reload the balances are the same.',
    ], ['ui/tests/e2e-live-walk.spec.ts']),
    flow('restore-file', 'Restore a wallet from a backup file', [
      'You download the encrypted backup file and open the wallet page on a new device.',
      'The wallet asks for the file and your phrase, and refuses a damaged file before it saves anything.',
      'The Accounts come back as you and the hub signed them.',
      'A device that already has this wallet takes the file only when it is newer, and only after you saved its present state.',
      'The restored wallet starts a dispute on the chain with these signatures.',
      'After the dispute period the contract returns the full collateral to your reserve.',
    ], ['ui/tests/e2e-file-restore.spec.ts']),
    flow('brainvault', 'Create a wallet from a name and password', [
      'You enter a name and a password, and the browser turns them into your keys with a long calculation.',
      'The same name, password and amount of work give the same wallet on every device.',
      'The wallet opens Accounts with three hubs, and your Entity signs your public profile.',
      'After a reload the password opens the same wallet with the same Accounts.',
    ], ['tests/e2e/recovery/e2e-brainvault-parity.spec.ts']),
    flow('networks', 'Switch between networks', [
      'You open the list of networks, which names each one and says where you have no wallet yet or that it is not open.',
      'You press another network, and the wallet opens your wallet there with its own empty balance and batch.',
      'You come back, and your money, the half-filled payment and the batch are where you left them.',
      'After a reload the wallet opens on the network that you chose last.',
    ], ['ui/tests/e2e-network-switch.spec.ts']),
    flow('two-tabs', 'Open the same wallet in two tabs', [
      'You open the wallet in one tab, and only that tab may run the Runtime and sign.',
      'You open it in a second tab, where a wrong password changes nothing.',
      'With the right password the first tab finishes its work, stops and forgets its keys before the second one takes over.',
      'The first tab says that the wallet is open elsewhere, and starts again only when you ask.',
      'A page that only reads the address directory cannot take the wallet away.',
    ], ['tests/e2e/runtime/e2e-active-tab-lock.spec.ts']),
    flow('tour', 'Learn the wallet with the tutorial', [
      'You start the tutorial, and it lights one real control at a time but never presses or signs for you.',
      'You get test money, pay, get paid, swap and lock your money, all as real actions in your hub Account.',
      'You try a dispute as a picture, then start a real one, sign it in the J-batch and see the money in your Reserve.',
      'A step ends only after the wallet has recorded its result, and a reload brings you back to the same step.',
    ], ['ui/tests/e2e-tutorial-basic.spec.ts']),
    flow('tour-advanced', 'Learn lending and companies with the tutorial', [
      'You lend to the bank, take the money back, borrow and repay, and every step ends on a signed position.',
      'You register a company with a second signer, issue its shares and take control shares for yourself.',
      'The company sells shares in the order book, you buy some, and the network counts your votes.',
      'You open an Account with a second hub, set a credit limit, move and withdraw money, and check a backup file.',
    ], ['ui/tests/e2e-tutorial-advanced.spec.ts']),
    flow('look', 'Change how the wallet looks', [
      'You change colors, layout or the order of the buttons, and the wallet saves the choice in this browser.',
      'You paste a skin, and the wallet refuses it if it asks for more than a look.',
      'If a saved skin is broken, the standard buttons stay, so you can still pay.',
      'Nothing is signed, and your balances stay the same.',
    ], ['ui/tests/e2e-appearance.spec.ts', 'ui/tests/e2e-ledger-home.spec.ts', 'ui/tests/e2e-wallet-skins.spec.ts']),
  ] },
  { id: 'payments', name: 'Receive and pay', flows: [
    flow('faucet', 'Get test money', [
      'You press one button, and the hub sends 100 test USDC through your Account with it.',
      'Your wallet and the hub both sign and save the new balance, without a chain transaction.',
      'A double click brings the money only once.',
      'The hub can never owe you more than your credit limit for it, so you raise the limit to get more.',
      'After a reload the money is still there.',
    ], ['ui/tests/e2e-home-faucet.spec.ts', 'ui/tests/e2e-repeat-faucet.spec.ts']),
    flow('pay', 'Pay another person', [
      'You enter a person and an amount, and the wallet shows the route through the hub and the exact fee.',
      'The Pay button stays off for a wrong amount or an unknown person, so nothing is signed.',
      'You press Pay, and your wallet and the hub sign a frame that locks the money under a secret.',
      'The payee reveals the secret, every Account on the way settles, and both people see “Paid”.',
      'The wallet saves the receipt in your history, and the chain is not touched.',
    ], ['ui/tests/e2e-payment.spec.ts']),
    flow('pay-both-ways', 'Two people pay each other', [
      'Alice and Bob each have an Account with a hub, but none with each other.',
      'Alice pays Bob, and the hub gets her money only with the secret that also pays Bob.',
      'Bob pays a part back in the same way, and both signed Accounts change without the chain.',
      'Both reload, and each Runtime restores the same balance from its own browser.',
    ], ['tests/e2e-payment.spec.ts', 'tests/e2e/payments/e2e-ahb-payment.spec.ts',
        'tests/e2e/payments/e2e-payment-smoke.spec.ts', 'tests/e2e/runtime/e2e-ahb-isolated.spec.ts']),
    flow('pay-request', 'Pay a shared link or a QR code', [
      'The payee types an amount, and the wallet makes a link and a QR code without moving any money.',
      'The payer opens the link or scans the code, and the wallet fills in the person and the sum.',
      'The payer chooses a route and presses Pay, and the payer and the hub sign the Account frame.',
      'The payee sees the money after their own Account has changed, without a chain transaction.',
    ], ['tests/e2e/payments/e2e-invoice-qr.spec.ts', 'tests/e2e/payments/e2e-pay-deeplink.spec.ts']),
    flow('pay-across-hubs', 'Pay someone at another hub', [
      'The payer and the payee use different hubs, and the wallet finds a route through several of them.',
      'Before you pay, it shows every hub on the route and the total fee.',
      'You press Pay, and each pair of neighbours signs a frame that locks the money under the same secret.',
      'The secret then settles every Account on the way, and each hub keeps exactly the quoted fee.',
      'The chain is not used, and the wallet remembers which route was the fastest.',
    ], ['tests/e2e/payments/e2e-three-hub-payment.spec.ts', 'tests/e2e/payments/e2e-multiroute-load.spec.ts']),
    flow('notifications', 'Notice an incoming payment', [
      'You are typing a payment of your own when another person pays you.',
      'You and the hub sign the new balance, and your Runtime saves it.',
      'A small notice appears, but it does not take the cursor or change what you typed.',
      'You open the receipt, close it and continue the unfinished payment.',
    ], ['ui/tests/e2e-notifications.spec.ts']),
    flow('extension', 'Receive with the wallet closed in Chrome', [
      'You load the xln extension, and its panel runs the same wallet as the site.',
      'You close the panel, and a hidden page of the extension takes the wallet over.',
      'Another person pays you: the hidden page signs with the hub, and the icon counts the payment.',
      'You open the wallet again, and it takes itself back, so it never runs twice.',
      'After a restart of Chrome a wallet without a password receives before you open it.',
    ], ['ui/tests/e2e-extension.spec.ts']),
    flow('move', 'Move money between the chain and the hub', [
      'You choose where the money is now and where it goes: a chain address, a reserve in the contract or a hub Account.',
      'The wallet refuses an amount that is not there, and asks first for permission to take a token from your chain address.',
      'You confirm, your Entity signs the batch, and one chain transaction carries it out for gas.',
      'The balances change only after the wallet has seen the transaction in a block.',
      'You can send to another person in the same way, and a withdrawal shows its transaction on the receipt.',
    ], ['ui/tests/e2e-reserve-funding.spec.ts', 'ui/tests/e2e-move.spec.ts', 'tests/e2e/payments/e2e-move.spec.ts']),
  ] },
  { id: 'swaps', name: 'Swap', flows: [
    flow('swap', 'Swap two assets on one network', [
      'You open Swap, and the wallet reads the live order book of the hub.',
      'You take a price, and the wallet shows the most you give, the fee and the least you receive.',
      'You sign the order, the hub fills it, and both assets change in the same Account without the chain.',
      'The wallet saves the trade once with its exact amounts, and it is still there after a reload.',
    ], ['ui/tests/e2e-swap.spec.ts']),
    flow('swap-cancel', 'Cancel an open order', [
      'You sign an order at a price that nobody takes yet.',
      'It waits in the book of the hub, and the Account holds the money, so you own it but cannot spend it.',
      'You reload the page, and the order is still waiting.',
      'You press Cancel, both sides sign, and the whole sum is free again without a chain transaction.',
    ], ['ui/tests/e2e-swap-cancel.spec.ts']),
    flow('swap-book', 'Trade from the order book', [
      'You choose a pair and see the offers in the book of the hub.',
      'You click an offer, the wallet copies its price, and your signed order is filled at once.',
      'If you set your own price, the order waits until someone takes it or you cancel it.',
      'The wallet refuses a price more than 30 percent away from the market before you can sign.',
      'Orders live in your signed Account with the hub, so a reload loses nothing and the chain is not used.',
    ], ['tests/e2e/swap/e2e-swap.spec.ts']),
    flow('swap-people', 'Trade with another person', [
      'Alice puts an offer into the book of the hub, and Bob sees it.',
      'Bob signs an order at her price, and the hub matches the two.',
      'Each of them settles in their own Account with the hub, by signatures and without the chain.',
      'If Bob takes only a part, the rest of the offer waits until someone takes it or Alice cancels it.',
      'The hub never matches two orders of the same person: it cancels the newer one.',
    ], ['tests/e2e/swap/e2e-swap-isolated.spec.ts', 'tests/e2e/swap/e2e-three-hub-swap.spec.ts']),
  ] },
  { id: 'cross-swaps', name: 'Cross-swap', flows: [
    flow('cross-swap', 'Swap between two networks', [
      'You choose what to give on one network and what to receive on the other, with a hub Account on each.',
      'You sign once, and the wallet saves both halves in one Runtime frame, so there is never only one of them.',
      'The Accounts on both networks lock the money, and the hub matches your order.',
      'Both Accounts then close with the same filled amount, while your wallet stays online.',
      'You see the exact result on both networks, and the trade itself needs no chain transaction.',
    ], ['ui/tests/e2e-cross-swap.spec.ts', 'ui/tests/e2e-cross-swap-weth.spec.ts', 'tests/e2e-cross-j-swap.spec.ts']),
    flow('cross-swap-partial', 'Close a partly filled cross-swap', [
      'You ask for more than the best offer on the other network holds.',
      'The hub fills the part that fits, and the rest of your order waits in its book.',
      'The Accounts on both networks keep the full sum locked until the order is closed.',
      'You press Cancel, and both Accounts settle the filled part and release the rest without a chain transaction.',
    ], ['ui/tests/e2e-cross-swap-partial.spec.ts::partly filled cross-network swap closes manually with exact legs on both chains']),
    flow('cross-swap-dispute', 'Dispute a partly filled cross-swap', [
      'A part of your order is filled, the rest waits, and the Accounts on both networks hold the full sum.',
      'You start a dispute in the Account that pays, and the wallet starts the other one by itself.',
      'The hub has one day to show on the paying network how much it sold, or it gets nothing.',
      'After two days your wallet takes this proof to the other network, so it must be open then and have gas there.',
      'When the periods end, the wallet closes both Accounts: the same filled part is paid, and the rest is yours again.',
      'What the hub cannot cover is recorded on the chain as its debt.',
    ], ['ui/tests/e2e-cross-swap-partial.spec.ts::a dispute of the paying Account brings the money of a partly filled cross-network swap on both chains']),
  ] },
  { id: 'lend', name: 'Lend', flows: [
    flow('loan', 'Save, borrow and repay', [
      'A saver lends money to the bank, which is the hub, and gets a signed claim against it.',
      'A borrower reads the highest total to repay and signs, and the bank pays the loan into the Account.',
      'The borrower pays another person with this money, and still owes the bank.',
      'The saver asks for the money back, and the bank pays as soon as the Account has room to receive it.',
      'The borrower repays in parts, with interest only for the time that has passed.',
      'Every step is an Account frame signed by both sides, and the chain is not used.',
    ], ['ui/tests/lending/e2e-principal.spec.ts', 'ui/tests/e2e-lending.spec.ts']),
    flow('savings', 'Keep savings and withdraw on demand', [
      'You lend 5 USDC to the hub with withdrawal on demand, and accept that it owes you this sum.',
      'Both sides sign, and the money moves from your balance into savings with a yearly rate.',
      'The bank changes its rate, your savings show the new one, and a reload changes nothing.',
      'You press Withdraw, and the hub pays the savings back into your Account without the chain.',
    ], ['ui/tests/lending/e2e-demand.spec.ts']),
    flow('bank', 'Approve and refuse borrowers as a bank', [
      'A bank officer connects to the Runtime of the hub with an access key and publishes the rates.',
      'The officer approves a borrower up to a limit, and the Entity of the hub signs and saves the decision.',
      'The officer withdraws the approval, so the next request gets no loan and no balance changes.',
      'That request waits at the bank: the officer refuses it with a reason, then approves a credit line, and the borrower reads both answers.',
      'The officer stops all new lending with one button.',
      'After a refused loan the hub still pays people as before, and none of this touches the chain.',
    ], ['ui/tests/lending/e2e-bank-policy.spec.ts', 'ui/tests/lending/e2e-unfunded.spec.ts']),
    flow('loan-refused', 'Enter a wrong loan amount', [
      'You open lending and enter zero, first to lend and then to borrow.',
      'The wallet keeps the button off, so nothing is signed and no balance changes.',
      'You go back and pay 25 USDC to another hub to see that the wallet still works.',
      'Your Account changes by exactly the sum and the fee, without the chain.',
    ], ['ui/tests/e2e-lending-availability.spec.ts', 'tests/e2e/product/e2e-lending.spec.ts']),
  ] },
  { id: 'credit', name: 'Credit and collateral', flows: [
    flow('accounts', 'Open Accounts with several hubs', [
      'You create a wallet, and it opens an Account with one hub.',
      'You choose another hub and the credit you give it, which is the most it may owe you.',
      'Your Entity signs the proposal, the hub signs its answer, and both save the first frame without the chain.',
      'With three hubs you have three separate Accounts, each with its own balance and limits.',
    ], ['tests/e2e/product/e2e-user-journey.spec.ts']),
    flow('credit-limit', 'Set the credit limit of a hub', [
      'You open the Account and see how much the hub may owe you in total and in each asset.',
      'You lower the total, refuse one asset and set the highest fee you accept.',
      'Your wallet signs the new limits and saves them, without the chain.',
      'The hub still owes you what it owed before, because a limit stops only new debt.',
      'The limits are the same after a reload, and you can raise them again.',
    ], ['ui/tests/e2e-account-credit.spec.ts']),
    flow('direct-credit', 'Give credit to a person without a hub', [
      'A seller opens an Account directly with a buyer, without a hub, and lets the buyer owe up to 50 USDC.',
      'Both wallets sign the Account and save it, and no collateral is locked.',
      'The buyer pays 20 USDC from this credit, without a fee, because nobody stands between them.',
      'Both wallets show the same signed debt of 20 USDC, also after a reload, and the chain is never touched.',
    ], ['ui/tests/e2e-direct-credit.spec.ts']),
    flow('collateral', 'Ask the hub to lock collateral', [
      'The hub owes you 100 USDC with only its promise behind it, and the wallet shows this money as unsecured.',
      'You ask the hub to cover the whole sum, and see the price before you agree.',
      'You sign, the fee is paid inside the Account, and the hub locks its own money in the contract on the chain.',
      'After the block both sides sign the new state, and the money moves from “Unsecured” to “Collateralized”.',
      'You can also ask the hub for a credit line: the request is signed and saved, but the hub decides.',
    ], ['ui/tests/e2e-collateral.spec.ts']),
    flow('rebalance', 'Let the hub lock collateral by itself', [
      'You set how much the hub may owe you before it must lock collateral, and the highest fee you accept.',
      'Money arrives until the debt of the hub reaches your limit, and your wallet asks for collateral by itself.',
      'The hub locks the collateral with a chain transaction, and both sides sign what the chain shows.',
      'When you pay a lot back, the hub takes free collateral out again with another transaction.',
      'If the hub crashes right after its transaction, it does not lock the money twice.',
    ], ['tests/e2e/payments/e2e-rebalance-bar.spec.ts']),
  ] },
  { id: 'disputes', name: 'Dispute and exit', flows: [
    flow('dispute', 'Dispute an Account and take the money out', [
      'You start a dispute, and the wallet stops payments in this Account.',
      'Your Entity signs a batch with the last state signed by both sides, and you send it to the chain.',
      'During the dispute period the other side may answer with a newer signed state.',
      'When the period ends, your wallet finishes the dispute, and the contract pays the collateral into your reserve.',
      'If the hub cannot cover everything it owes, the chain records the rest as its debt.',
      'The Account is closed for good, and you withdraw the reserve to any address.',
    ], ['ui/tests/e2e-dispute-finality.spec.ts', 'tests/e2e-dispute.spec.ts']),
    flow('debt', 'See what you still owe after a dispute', [
      'The hub gives your wallet credit, and you spend 150 USDC of it.',
      'You start a dispute on the chain, without any collateral or reserve to cover the 150 USDC.',
      'After the dispute period the contract closes the Account and records a debt of 150 USDC.',
      'Both sides read the same debt from the chain, and your wallet shows it as “You owe”.',
    ], ['tests/e2e/product/e2e-debt-ledger.spec.ts']),
  ] },
  { id: 'offline', name: 'Offline and tower', flows: [
    flow('tower-restore', 'Restore a lost device from the tower', [
      'You choose a tower, and the wallet sends it encrypted backups that it cannot read.',
      'You lose the device, open the wallet page on a new one and enter your secret and the address of the tower.',
      'The tower returns its newest copy, and the wallet checks it before it saves anything.',
      'The Accounts are back in the same signed state, without a chain transaction.',
      'You pay from the restored wallet, and the hub accepts it as the same one.',
      'If you find the first device again, it says that it is behind, and takes the newer state only after you saved its own.',
    ], ['ui/tests/e2e-tower-restore.spec.ts', 'ui/tests/e2e-recovery-words.spec.ts', 'tests/e2e/recovery/e2e-watchtower-recovery.spec.ts']),
    flow('tower-protects', 'The tower answers a dishonest hub while you are offline', [
      'You appoint a tower to answer disputes, and it keeps the newest state signed by you and the hub.',
      'You receive more money, the newer state goes to the tower without a click, and you go offline.',
      'The hub starts a dispute on the chain with an old state that gives you less.',
      'In the second half of the response time the tower sends the newer state to the contract and pays its own gas.',
      'When the dispute ends, the full sum is in your reserve, and you see it when you return.',
    ], ['ui/tests/e2e-dispute-protection.spec.ts']),
    flow('protection', 'Check who protects your money', [
      'You open the protection screen, which shows how much money is unsecured and that nobody keeps your backup.',
      'You add a tower, the wallet sends it an encrypted backup, and the tower returns a receipt for the exact frame.',
      'You appoint the tower to answer disputes, and it confirms this with a signed receipt.',
      'You remove the tower, and the screen says again that there is no backup.',
      'Your balances do not change, and the chain is not touched.',
    ], ['ui/tests/e2e-sovereignty.spec.ts']),
    flow('hub-down', 'Leave while the hub, its server and the tower are down', [
      'The hub, its server and the tower stop, but your keys and the last signed state are in your browser.',
      'You enter the address of another chain server, because the old one went through the hub.',
      'You start a dispute, and the contract accepts the signed state without any help from the hub.',
      'You also send your own reserve to an outside address at once.',
      'The page server stops too, and the wallet still opens from this browser and shows the running dispute.',
      'The collateral is paid after the dispute period. A separate two-part test waits a real day for that.',
    ], ['ui/tests/e2e-hub-outage-exit.spec.ts']),
  ] },
  { id: 'companies', name: 'Company', flows: [
    flow('company', 'Create a company and issue its shares', [
      'You get gas, enter the name of a company and register it with a chain transaction.',
      'The contract gives the company a number and stores the hash of its board, where you are the only director.',
      'You switch to the company, and its board signs its public name.',
      'You release the shares, and a second transaction moves 100 billion control and 100 billion dividend shares into its reserve.',
      'The wallet shows both kinds of shares after it has seen the block.',
    ], ['ui/tests/e2e-tutorial-company.spec.ts::a person registers a real Entity, releases both share classes, then another wallet can open']),
    flow('board', 'Run a company with two directors', [
      'The first director shows a code, and the second one scans it on a phone and signs with their own key.',
      'If the form changes later, the old signature is void, and the company is registered on the chain only with a new one.',
      'One director alone cannot act, so the phone of the second one joins the company with an invitation.',
      'One proposes and the other approves, and only then does the Entity of the company save the decision.',
      'The company opens a hub Account and pays from it with both signatures, without the chain.',
    ], [
      'ui/tests/e2e-tutorial-company.spec.ts::two independent BrainVaults form a registered 2-of-2 board and sign together',
      'ui/tests/e2e-two-of-two-wallet.spec.ts',
    ]),
    flow('shares-trade', 'Trade company shares', [
      'You register a company and release its shares, and they land in the reserve of the company.',
      'The company opens an Account with a hub and adds its control share there, without a chain transaction.',
      'A chain transaction locks half a million shares in that Account, and the wallet waits for the block.',
      'The company offers them for USDC, and the hub puts the signed order into the book.',
      'Another person gets 100 USDC, finds the offer and signs an order at that price.',
      'The hub matches the two orders without the chain: the buyer sees the shares, and the company sees 50 USDC.',
    ], ['ui/tests/e2e-company-shares.spec.ts']),
    flow('board-replace', 'Replace the board', [
      'The board proposes its successor, or owners of more than half of the control shares in circulation do it without the board.',
      'A new director has followed the company as an observer before, so that device already has the full state.',
      'The wallet stores the hash of the new board on the chain and sends the signed proposal, and the contract checks the right to propose.',
      'The contract then waits at least one day. The board cannot take its proposal back, only a control majority can cancel it.',
      'After the delay you activate the new board on the chain, and from then on only it signs for the company.',
      'For seven more days the signatures of the old board still prove older Account states in a dispute.',
    ], ['ui/tests/e2e-board-replacement.spec.ts']),
  ] },
  { id: 'custody', name: 'Custody exchange', flows: [
    flow('custody-login', 'Sign in to the exchange with the wallet', [
      'The exchange shows a QR code, and you scan it with your wallet.',
      'The wallet shows which site asks, and warns that the exchange will hold your deposits.',
      'If you refuse, the exchange says so and you stay signed out.',
      'If you agree, your wallet signs the request, and the exchange signs you in without a password.',
      'No money moves, and a payment you had started stays as it was.',
    ], ['ui/tests/e2e-bridge-login.spec.ts']),
    flow('custody-shop', 'Pay a shop order', [
      'You choose goods in a shop, and it shows an order with a QR code.',
      'You scan it, and the wallet fills in the shop, the order number and a sum that you cannot change.',
      'You press Pay, and the money goes through signed Account frames, without the chain.',
      'The exchange receives it for the shop, finds the order number and marks the order as paid.',
    ], ['ui/tests/e2e-bridge-shop.spec.ts']),
    flow('custody-money', 'Deposit to the exchange, trade and withdraw', [
      'You sign in with the wallet, and the exchange refuses a withdrawal because you have no balance yet.',
      'You pay its deposit code from the wallet, and the exchange adds the money after its own Runtime has saved it.',
      'You withdraw, and the exchange pays your wallet once through the hub and takes the fee from your balance.',
      'You withdraw to a chain address too, and only this way needs a chain transaction.',
      'You trade on a simulated market, and the books of the exchange match every deposit and withdrawal.',
    ], ['tests/e2e-custody.spec.ts']),
  ] },
];

export const FLOWS: readonly Flow[] = FLOW_GROUPS.flatMap(group => group.flows);

/**
 * Svelte wallet, switched off by the owner on 24 December 2026; the code stays.
 * No gate, recorded flow or default run starts these tests. By name they still run: a spec of ui/tests on the wallet
 * stand with XLN_LOCAL_PROD_SMOKE_WALLET_UI=svelte, any other with VITE_SVELTE_WALLET=1, which lets /app open that wallet.
 */
export const SVELTE_SPECS: readonly string[] = [
  'frontend/tests/brainvault-default.spec.ts',
  'frontend/tests/brainvault-recovery-choice.spec.ts',
  'tests/e2e/payments/e2e-move.spec.ts::Svelte account to remote reserve credits the selected React wallet',
  'tests/e2e/runtime/e2e-active-tab-lock.spec.ts::second /app tab takes ownership and first becomes inactive',
  'tests/e2e/runtime/e2e-active-tab-lock.spec.ts::inactive tab stays inert until explicit active-lock claim',
  'tests/e2e/runtime/e2e-active-tab-lock.spec.ts::pay deeplink path also participates in ownership handoff',
  'ui/tests/e2e-svelte-cross-tutorial.spec.ts',
  'ui/tests/e2e-svelte-dispute-finality.spec.ts',
  'ui/tests/e2e-svelte-pay.spec.ts',
  'ui/tests/e2e-svelte-swap-notification.spec.ts',
  'ui/tests/e2e-svelte-tower-restore.spec.ts',
  'ui/tests/e2e-svelte-tutorial.spec.ts',
  'ui/tests/lending/e2e-svelte-principal.spec.ts',
];

/** Browser specs that check something other than what a wallet user does, each with its reason. */
export const OTHER_SPECS: Readonly<Record<string, string>> = {
  'frontend/tests/qa-panel.spec.ts': 'this control panel',
  'frontend/tests/qa-recordings.spec.ts': 'load test recordings',
  'frontend/tests/runtime-command-journal.spec.ts': 'remote operator commands',
  'frontend/tests/tools.spec.ts': 'tools directory',
  'tests/e2e/product/e2e-ui-screenshots.spec.ts': 'screenshots of every screen',
  'tests/e2e/recovery/e2e-storage-writer-lock.spec.ts': 'browser storage without a wallet screen',
  'tests/e2e/runtime/demo/e2e-embed-demo.spec.ts': 'presenter demo',
  'tests/e2e/runtime/e2e-radapter-remote-part-1.spec.ts': 'operator access to a remote Runtime',
  'tests/e2e/runtime/e2e-radapter-remote-part-2.spec.ts': 'operator access to a remote Runtime',
  'tests/e2e/runtime/e2e-runtime-ingress-debug.spec.ts': 'malformed input from a developer page',
  'tests/sites/dockview.spec.ts': 'public site',
  'tests/sites/docs-site.spec.ts': 'public site',
  'tests/sites/install-site.spec.ts': 'public site',
  'tests/sites/rcpan-site.spec.ts': 'public site',
  'tests/sites/stack-site.spec.ts': 'public site',
  'tests/sites/xln-mascot.spec.ts': 'public site',
  'ui/tests/e2e-hub-outage-payout.spec.ts': 'two phases separated by the real dispute period',
  'ui/tests/e2e-ledger-entry.spec.ts': 'checks a downloaded release archive',
  'ui/tests/e2e-visual-pipeline.spec.ts': 'screenshots of every screen',
};

/** Problems of the list itself: a spec in no flow, a test that does not exist, a repeated id. */
export const catalogProblems = (
  specs: readonly string[],
  tests: readonly { file: string; title: string }[],
): string[] => {
  const files = new Set(specs);
  const ids = new Set(tests.map(test => `${test.file}::${test.title}`));
  const problems: string[] = [];
  const excluded = new Set<string>([...Object.keys(OTHER_SPECS), ...SVELTE_SPECS]);
  for (const spec of excluded) if (!(spec.includes('::') ? ids : files).has(spec)) problems.push(`FLOW_SPEC_MISSING:${spec}`);
  const listed = new Set<string>([...excluded].filter(spec => !spec.includes('::')));
  // A flow and a group are both named on the command line.
  const seen = new Set<string>(FLOW_GROUPS.map(group => group.id));
  for (const item of FLOWS) {
    if (seen.has(item.id)) problems.push(`FLOW_ID_REPEATED:${item.id}`);
    seen.add(item.id);
    for (const spec of item.tests) {
      if (!(spec.includes('::') ? ids : files).has(spec)) problems.push(`FLOW_TEST_MISSING:${item.id}:${spec}`);
      const [file = ''] = spec.split('::');
      if (excluded.has(file) || excluded.has(spec)) problems.push(`FLOW_SPEC_EXCLUDED_AND_USED:${spec}`);
      listed.add(file);
    }
  }
  for (const file of files) if (!listed.has(file)) problems.push(`FLOW_MISSING_FOR_SPEC:${file}`);
  // A file listed by title must have every one of its tests in some flow.
  const all = new Set(FLOWS.flatMap(item => item.tests));
  const byTitle = new Set([...all].filter(spec => spec.includes('::')).map(spec => spec.split('::')[0]));
  for (const test of tests) {
    if (byTitle.has(test.file) && !all.has(test.file) && !all.has(`${test.file}::${test.title}`)) {
      problems.push(`FLOW_MISSING_FOR_TEST:${test.file}::${test.title}`);
    }
  }
  return problems;
};
