import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { EntityMark, NetworkMark } from '../Marks';
import { useI18n } from '../../i18n/useI18n';
import { Picker, type Choice } from '../Picker';
import { DEFAULT_MAX_REBALANCE_FEE_BPS } from '@xln/core/account/credit-policy/types';
import { wholeUsdToAnchoredAmount } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { isDemoNetwork } from '@xln/frontend/lib/config/demo-accounts';
import { automaticCollateralNote, automaticCollateralRange, expectedHubFee } from '../../runtime/financial/collateral-policy';
import type { Stack } from '../../runtime/hosted';
import { stackMoney } from '../../runtime/money-asset';
import {
  chosenHubIds,
  hubChoices,
  hubFeeText,
  hubOnline,
  keepProtection,
  missingAccounts,
  openingCreditUsd,
  setupProblem,
  suggestedHub,
  type CollateralChoice,
  type HubChoice,
  type SetupAnswers,
  suggestedNetworks,
  type WalletSetup as Setup,
} from '../../runtime/wallet-setup';
import '../../styles/setup.css';

type Props = {
  /** A saved wallet whose old network was cleared here. */
  restarted: boolean;
  stack: Stack;
  suggestedCollateral: CollateralChoice;
  /** Primary Entity ID derived before entering setup. */
  derivedEntityId?: string | undefined;
  /** Result of checking watchtowers for existing encrypted backups under this Entity ID. */
  backupCheckedNote?: string | undefined;
  /** Kept by the caller, so an error or a step back loses nothing. */
  answers: SetupAnswers;
  onAnswer: (patch: Partial<SetupAnswers>) => void;
  /** The backup settings. */
  children: ReactNode;
  onDone: (setup: Setup) => void;
  onBack: () => void;
};

const usd = (value: number): string => `$${value.toLocaleString('en-US')}`;

const toggled = (set: ReadonlySet<string>, key: string): Set<string> => {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
};

function hubFacts(choice: HubChoice): string {
  const live = choice.hubs.find(hub => hub.online);
  if (!live) return 'Offline now';
  const { routing } = live;
  const reach = !routing ? '' : routing.reachable
    ? `Reaches ${routing.reachable} other ${routing.reachable === 1 ? 'hub' : 'hubs'}, ${routing.peers} directly.`
    : 'No links to other hubs yet.';
  const credit = `May owe you up to ${usd(openingCreditUsd(choice))} in one account.`;
  const owner = choice.operator ? 'Run by this site.' : 'Run by other people: this site does not know who.';
  return [owner, reach, credit].filter(Boolean).join(' ');
}

const hubName = (choice: HubChoice): string => (choice.operator ? choice.name : `${choice.name} · ${choice.key.slice(-8)}`);

/** Every hub that this site knows, as one row of the list. Anyone can run one, so a row says whose it is. */
const hubRows = (choices: readonly HubChoice[]): Choice<string>[] => choices.map(choice => {
  const ids = choice.hubs.map(hub => hub.entityId).join(' ');
  return {
    id: choice.key,
    mark: <EntityMark id={choice.hubs[0].entityId} hub />,
    name: hubName(choice),
    note: hubFacts(choice),
    fact: hubFeeText(choice),
    find: ids,
    refused: hubOnline(choice) ? undefined : 'Offline now',
    data: { 'data-site-hub': choice.operator ? choice.name : undefined, 'data-hub-ids': ids },
  };
});

/**
 * The one step between a new key and an open wallet: name, hubs, protection, backup, rules.
 * Every value is visible and editable here, and nothing is sent before the button.
 */
export function WalletSetup({ restarted, stack, suggestedCollateral, derivedEntityId, backupCheckedNote, answers, onAnswer, children, onDone, onBack }: Props) {
  const { t } = useI18n();
  const choices = hubChoices(stack);
  const first = suggestedHub(choices);
  const { name, accepted = false, collateral = suggestedCollateral } = answers;
  const hubs = answers.hubs ?? new Set(first ? [first.key] : []);
  const networks = answers.networks ?? new Set(suggestedNetworks(stack));
  const suggested = suggestedNetworks(stack);
  const listed = stack.jurisdictions.filter(chain => suggested.includes(chain.key) || networks.has(chain.key));
  const more = stack.jurisdictions.filter(chain => !listed.includes(chain));

  const chosen = (choice: HubChoice): boolean => hubs.has(choice.key) && hubOnline(choice);
  const hubIds = chosenHubIds(stack, hubs, networks);
  const problem = setupProblem(name, collateral);
  const automatic = collateral.mode === 'autopilot';
  // The same dollar limits hold for every asset, so the form counts them in the dollar of the home network.
  const money = stackMoney(stack, stack.jurisdiction.key);
  const units = (value: number): bigint => (money ? wholeUsdToAnchoredAmount(money, BigInt(value)) : 0n);
  const wholeUsd = (value: bigint): string => usd(Math.ceil(Number(value / 10n ** BigInt((money?.decimals ?? 2) - 2)) / 100));
  const limits = {
    softLimit: units(collateral.softLimitUsd), maxFee: units(collateral.maxFeeUsd), maxFeeBps: DEFAULT_MAX_REBALANCE_FEE_BPS,
  };
  const hubFee = money ? expectedHubFee(money.tokenId) : null;
  const asks = hubFee && automaticCollateralRange(hubFee, limits);
  const limitsNote = hubFee ? automaticCollateralNote(hubFee, limits, wholeUsd)
    : `${stack.jurisdiction.name} names no dollar asset, so the fee of a hub cannot be shown in dollars here.`;
  const withoutMoney = stack.jurisdictions.filter(chain => networks.has(chain.key) && !stackMoney(stack, chain.key));
  const testNetwork = isDemoNetwork(stack.jurisdictions.map(chain => chain.chainId));
  const limit = (key: 'softLimitUsd' | 'maxFeeUsd', label: string) => (
    <label className="field">
      <span className="field-label">{label}</span>
      <input className="input" inputMode="numeric" maxLength={9} value={String(collateral[key])} data-testid={`setup-${key}`}
        onChange={event => onAnswer({ collateral: { ...collateral, [key]: Number(event.target.value.replace(/\D/g, '')) } })} />
    </label>
  );
  return (
    <form className="gate-form wallet-setup fade-in" data-testid="wallet-setup"
      onSubmit={event => {
        event.preventDefault();
        if (accepted && !problem) onDone({ name: name.trim(), hubIds, collateral: keepProtection(collateral), networks: [...networks] });
      }}>
      <header>
        <h1>Set up your wallet</h1>
        {derivedEntityId ? (
          <div className="gate-identity-preview" data-testid="setup-entity-id">
            <span>Derived Entity ID</span>
            <code className="mono" title={derivedEntityId}>
              {derivedEntityId.length > 18 ? `${derivedEntityId.slice(0, 10)}…${derivedEntityId.slice(-6)}` : derivedEntityId}
            </code>
          </div>
        ) : null}
        {backupCheckedNote ? <p className="note" data-testid="setup-backup-checked">{backupCheckedNote}</p> : null}
        {restarted && <p>{testNetwork ? 'The test network was reset' : 'The network has changed'}, so this wallet starts empty. Its keys are the same.</p>}
      </header>

      <section>
        <h3>Your name</h3>
        <div className="setup-name">
          <span className="avatar" aria-hidden="true">{([...name.trim()][0] ?? '?').toUpperCase()}</span>
          <input className="input boxed" aria-label="Your name" value={name} maxLength={32} autoComplete="off"
            onChange={event => onAnswer({ name: event.target.value })} data-testid="setup-name" />
        </div>
        <p className="note">Everyone on the network can see it. You can change it later in Settings.</p>
      </section>

      <section>
        <h3>Your hub</h3>
        <p className="note">A hub carries your payments and swaps. Choose one or more, or none and add one later.</p>
        {stack.hubsUnavailable && (
          <p className="note" role="status" data-testid="setup-hubs-unavailable">
            The testnet did not answer, so its hubs cannot be listed now. Open your wallet without one. On Home, Open account takes the
            entity id of any hub by hand.
          </p>
        )}
        <Picker label="Your hubs" testId="setup-hubs-picker" optionTestId="setup-hub" placeholder="No hub" empty="No hub is known here."
          value={null} values={new Set(choices.filter(chosen).map(choice => choice.key))} choices={hubRows(choices)}
          onChange={key => onAnswer({ hubs: toggled(hubs, key) })}
          foot={close => <button type="button" className="btn primary sm" onClick={close} data-testid="setup-hubs-done">Done</button>} />
        {choices.filter(chosen).map(choice => (
          <p key={choice.key} className="note" data-testid="setup-hub-chosen">
            <strong>{hubName(choice)}</strong> · {hubFeeText(choice)}. {hubFacts(choice)}
          </p>
        ))}
        {stack.jurisdictions.length > 1 && choices.some(chosen) && (
          <div className="setup-networks" role="group" aria-label="Jurisdictions for your accounts">
            <span className="field-label">Open an account on</span>
            {listed.map(chain => (
              <label key={chain.key} className={networks.has(chain.key) ? 'chosen' : ''}>
                <input type="checkbox" checked={networks.has(chain.key)} onChange={() => onAnswer({ networks: toggled(networks, chain.key) })}
                  data-testid="setup-network" data-network={chain.name} />
                {chain.name}
              </label>
            ))}
            {more.length > 0 && (
              <Picker label="Another Jurisdiction" testId="setup-more-networks" placeholder="Add a Jurisdiction" value={null}
                choices={more.map(chain => ({ id: chain.key, name: chain.name, mark: <NetworkMark name={chain.name} size={28} /> }))}
                onChange={key => onAnswer({ networks: toggled(networks, key) })} />
            )}
          </div>
        )}
        <div data-testid="setup-hub-result">
          {missingAccounts(stack, hubs, networks).map(text => <p key={text} className="note">{text}</p>)}
          {hubIds.length > 0 && withoutMoney.map(chain => (
            <p key={chain.key} className="note" data-testid="setup-no-money">
              {chain.name} names no dollar asset, so no account opens there by itself. Open it from Home and choose the currency.
            </p>
          ))}
          <p className="note">
            {hubIds.length > 0 ? 'You can change later how much a hub may owe you.' : 'No account opens now. You can open one from Home.'}
          </p>
        </div>
      </section>

      <section>
        <label className="setup-switch">
          <span>
            <strong>Protect my balance automatically</strong>
            <small>
              {!automatic ? 'What a hub owes you stays its promise until you ask it for collateral yourself.'
                : asks ? `Once a hub owes you ${wholeUsd(asks.from)} in one asset, your wallet asks it to lock that money for you in the jurisdiction. Each time costs less than 0.5%, at most ${usd(collateral.maxFeeUsd)}, and is paid without asking you.`
                : limitsNote}
            </small>
          </span>
          <input type="checkbox" role="switch" className={automatic ? 'switch on' : 'switch'} checked={automatic} data-testid="setup-auto-collateral"
            onChange={event => onAnswer({ collateral: { ...collateral, mode: event.target.checked ? 'autopilot' : 'manual' } })} />
        </label>
        {automatic && (
          <details className="disclosure">
            <summary>Limits</summary>
            <div className="setup-limits">
              {limit('softLimitUsd', 'Lock from, $')}
              {limit('maxFeeUsd', 'Highest fee, $')}
            </div>
            <p className="note" data-testid="setup-collateral-range">{limitsNote}</p>
          </details>
        )}
      </section>

      {children}

      <section className="setup-rules">
        <h3>{t('setup.rulesTitle')}</h3>
        <ul>
          {testNetwork && <li>{t('setup.ruleTestnet')}</li>}
          <li>{t('setup.ruleKeys')}</li>
          <li>{t('setup.ruleLiveness')}</li>
          <li>{t('setup.ruleCredit')}</li>
        </ul>
        <p className="note">
          <Link to="/terms" target="_blank" rel="noreferrer" data-testid="setup-terms-link">
            {t('setup.readFullTerms')}
          </Link>
        </p>
        <label className="check-row">
          <input type="checkbox" checked={accepted} onChange={event => onAnswer({ accepted: event.target.checked })} data-testid="setup-accept" />
          {t('setup.acceptRules')}
        </label>
      </section>

      {problem && <p className="note issue" data-testid="setup-problem">{problem}</p>}
      <div className="gate-form-actions">
        <button type="button" className="btn quiet" onClick={onBack}>Back</button>
        <button type="submit" className="btn primary" disabled={!accepted || Boolean(problem)} data-testid="setup-open">
          Open wallet
        </button>
      </div>
    </form>
  );
}
