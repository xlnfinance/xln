import { useNavigate } from 'react-router-dom';
import { openSkinEditor } from '@xln/frontend/lib/wallet-shells/skin-editor';
import { glassSlider } from '@xln/frontend/lib/styles/glass';
import { samplePosition } from '../rcpan/position';
import { ValueBar } from '../value/VisualValue';
import { Icon } from '../Icons';
import { PlaceSettings } from './BalanceSettings';
import { Part } from './Part';
import { useApp } from '../../runtime/store';
import { ACCENTS, MATERIALS, NUMBER_FONTS, RISK_COLORS } from '../../runtime/design';
import { chooseTutorial, restartTutorial, useTourProgress } from '../../tour/progress';
import { TUTORIALS } from '../../tour/tutorials';
import { Picker } from '../Picker';
import { LOCALE_LABELS, SUPPORTED_LOCALES, type Locale } from '../../i18n';
import { useI18n } from '../../i18n/useI18n';

const bindGlass = (input: HTMLInputElement) => glassSlider(input).destroy;

export function Appearance() {
  const showGuide = useApp(s => s.showXlnMascot);
  const setShowGuide = useApp(s => s.setShowXlnMascot);
  const theme = useApp(s => s.theme);
  const density = useApp(s => s.density);
  const setDensity = useApp(s => s.setDensity);
  const design = useApp(s => s.design);
  const setDesign = useApp(s => s.setDesign);
  const setTheme = useApp(s => s.setTheme);
  const plainBars = useApp(s => s.plainBars);
  const setPlainBars = useApp(s => s.setPlainBars);
  const creditBars = useApp(s => s.creditBars);
  const setCreditBars = useApp(s => s.setCreditBars);
  const { locale, setLocale } = useI18n();
  return (
    <>
      <Part title="Look">
        <div className="setting">
          <div className="t">Language</div>
          <Picker
            compact
            label="Language"
            searchPlaceholder="Search languages"
            value={locale}
            onChange={code => void setLocale(code as Locale)}
            testId="settings-language"
            choices={SUPPORTED_LOCALES.map(code => ({
              id: code,
              mark: <span className="mark letters" style={{ '--mark': '24px', '--from': '210', '--to': '245' } as React.CSSProperties}>{code.toUpperCase()}</span>,
              name: LOCALE_LABELS[code],
            }))}
          />
        </div>
        <div className="setting">
          <div className="t">Theme</div>
          <span className="segc">
            <button type="button" className={theme === 'dark' ? 'active' : ''} onClick={() => setTheme('dark')}>
              <Icon name="moon" size={13} /> Dark
            </button>
            <button type="button" className={theme === 'light' ? 'active' : ''} onClick={() => setTheme('light')}>
              <Icon name="sun" size={13} /> Light
            </button>
          </span>
        </div>
        <div className="setting">
          <div>
            <div className="t">Color scheme</div>
            <div className="s">{ACCENTS.find(entry => entry.id === design.accent)?.hint}</div>
          </div>
          <span className="segc" role="group" aria-label="Color scheme">
            {ACCENTS.map(entry => (
              <button
                key={entry.id}
                type="button"
                className={design.accent === entry.id ? 'active' : ''}
                aria-pressed={design.accent === entry.id}
                onClick={() => setDesign(entry.id === 'mono' ? { accent: 'mono', material: 'obsidian' } : { accent: entry.id })}
                data-testid={`design-accent-${entry.id}`}
                title={entry.title}
              >
                {entry.swatch ? <i className="sw" style={{ background: entry.swatch }} /> : null}
                {entry.title}
              </button>
            ))}
          </span>
        </div>
        {design.accent === 'custom' ? (
          <div className="setting">
            <div className="t">Custom accent</div>
            <span className="field-row" style={{ gap: 8 }}>
              <input
                type="color"
                value={design.accentHex}
                onChange={event => setDesign({ accentHex: event.target.value })}
                aria-label="Accent color"
                data-testid="design-accent-hex"
              />
              <span className="mono muted">{design.accentHex}</span>
            </span>
          </div>
        ) : null}
        <div className="setting">
          <div>
            <div className="t">Material</div>
            <div className="s">{MATERIALS.find(entry => entry.id === design.material)?.hint}</div>
          </div>
          <span className="segc">
            {MATERIALS.map(entry => (
              <button
                key={entry.id}
                type="button"
                className={design.material === entry.id ? 'active' : ''}
                onClick={() => setDesign({ material: entry.id })}
                data-testid={`design-material-${entry.id}`}
              >
                {entry.title}
              </button>
            ))}
          </span>
        </div>
        <div className="setting">
          <div>
            <div className="t">Numbers</div>
            <div className="s">{NUMBER_FONTS.find(entry => entry.id === design.numbers)?.hint}</div>
          </div>
          <span className="segc">
            {NUMBER_FONTS.map(entry => (
              <button
                key={entry.id}
                type="button"
                className={design.numbers === entry.id ? 'active' : ''}
                onClick={() => setDesign({ numbers: entry.id })}
                data-testid={`design-numbers-${entry.id}`}
              >
                {entry.title}
              </button>
            ))}
          </span>
        </div>
        <div className="setting">
          <div>
            <div className="t">Color of unsecured money</div>
            <div className="s">{RISK_COLORS.find(entry => entry.id === design.risk)?.hint}</div>
          </div>
          <span className="segc">
            {RISK_COLORS.map(entry => (
              <button
                key={entry.id}
                type="button"
                className={design.risk === entry.id ? 'active' : ''}
                onClick={() => setDesign({ risk: entry.id })}
                data-testid={`design-risk-${entry.id}`}
              >
                <i className="sw" style={{ background: entry.swatch }} />
                {entry.title}
              </button>
            ))}
          </span>
        </div>
        <div className="setting">
          <label className="xln-glass-slider">
            <span>Liquid Glass</span><span data-glass-level="" />
            <input type="range" min="0" max="100" aria-label="Liquid Glass" data-testid="design-glass" ref={bindGlass} />
            <small>Opaque</small><small>Glass</small>
          </label>
        </div>
        <div className="setting stacked design-sample" data-testid="design-sample">
          <div className="hero-label">Sample</div>
          <div className="display num" style={{ fontSize: 32 }}>
            $1,284,500<span className="dec">.00</span>
          </div>
          <div className="rb">
            <ValueBar position={samplePosition(950_000n, 200_000n, 134_500n)} size="total" />
          </div>
          {/* Presentation, not controls: this card shows what the chosen design
            looks like, so these must not read as buttons a person can press. */}
          <div className="actions" style={{ marginTop: 12 }} aria-hidden>
            <span className="btn primary sm">Pay</span>
            <span className="btn sm">Receive</span>
          </div>
        </div>
      </Part>
      <Part title="Home" note="Its layout, and which kinds of money it shows.">
        <div className="setting">
          <div>
            <div className="t">Home layout</div>
            {density === 'desk' && <div className="s">Desk uses Overview on small screens.</div>}
          </div>
          <span className="segc" role="group" aria-label="Home layout">
            {([['comfort', 'Overview'], ['compact', 'Compact'], ['desk', 'Desk']] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={density === id ? 'active' : ''}
                aria-pressed={density === id}
                onClick={() => setDensity(id)}
                data-testid={'density-' + id}
              >
                {label}
              </button>
            ))}
          </span>
        </div>
        <label className="setting">
          <span>
            <span className="t">Bars of Reserve and External on-chain</span>
            <span className="s" style={{ display: 'block' }}>This money is always fully yours, so its bar is all green.</span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-plain-bars"
            checked={plainBars}
            onChange={event => setPlainBars(event.target.checked)}
            aria-label="Show bars of Reserve and External on-chain"
          />
        </label>
        <label className="setting">
          <span>
            <span className="t">Unused credit on the bars</span>
            <span className="s" style={{ display: 'block' }}>A limit is often much larger than the money. It is drawn in full, so the money looks shorter.</span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-credit-bars"
            checked={creditBars}
            onChange={event => setCreditBars(event.target.checked)}
            aria-label="Show unused credit on the bars of Accounts"
          />
        </label>
        <div className="setting">
          <div>
            <div className="t">Wallet actions</div>
            <div className="s">Choose shortcuts and their order.</div>
          </div>
          <button type="button" className="btn sm" data-testid="wallet-skins" onClick={openSkinEditor}>
            Wallet skins
          </button>
        </div>
        <PlaceSettings />
      </Part>
      <Part title="Help">
        <label className="setting">
          <span>
            <span className="t">xln guide</span>
            <span className="s" style={{ display: 'block' }}>
              A helper that answers from the public documentation. You can move it on the screen.
            </span>
          </span>
          <input
            type="checkbox"
            data-testid="settings-xln-mascot-toggle"
            checked={showGuide}
            onChange={event => setShowGuide(event.target.checked)}
            aria-label="Show xln guide"
          />
        </label>
      </Part>
    </>
  );
}

export function TutorialSettings() {
  const navigate = useNavigate();
  const { places } = useTourProgress();
  const start = (open: () => void) => () => { open(); navigate('/'); };
  return (
    <>
      {TUTORIALS.map(tutorial => {
        const done = places[tutorial.id]?.done.length ?? 0;
        return (
          <div className="setting" key={tutorial.id}>
            <div>
              <div className="t">{tutorial.title}</div>
              <div className="s">{done > 0 ? `${done} of ${tutorial.steps.length} done in this wallet.` : tutorial.note}</div>
            </div>
            <span className="chips">
              {places[tutorial.id] ? (
                <button type="button" onClick={start(() => chooseTutorial(tutorial.id))} data-testid={`tour-resume-${tutorial.id}`}>Resume</button>
              ) : null}
              <button type="button" onClick={start(() => restartTutorial(tutorial))} data-testid={`tour-replay-${tutorial.id}`}>
                {places[tutorial.id] ? 'Start again' : 'Start'}
              </button>
            </span>
          </div>
        );
      })}
    </>
  );
}
