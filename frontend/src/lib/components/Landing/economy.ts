/** Money that exists only as an entry in an account, in the US, the euro area and China taken together. Our calculation. */
export const ENTRIES = {
  percent: 93,
  sources: [
    { name: 'Federal Reserve, November 2026', url: 'https://www.federalreserve.gov/releases/h6/current/default.htm' },
    { name: 'ECB, October 2026', url: 'https://ecb.europa.eu/press/stats/md/html/ecb.md2610~4bad1d63b5.en.html' },
    { name: 'China Daily for China, November 2026', url: 'https://global.chinadaily.com.cn/a/202612/22/WS6b29d884e4b03ebf851a3b55.html' },
  ],
} as const;

/** One is a stock and one is a flow. They never share a bar and are never added. */
export const ECONOMY = [
  { kind: 'Held', trillions: '567', text: 'of financial assets sit on the books of banks, funds, insurers and central banks.',
    note: 'End of 2025, 21 economies and the euro area. Gross: claims between institutions are counted more than once.', source: 'FSB, December 2026', url: 'https://www.fsb.org/uploads/2026-Underlying-data-for-dashboard.xlsx' },
  { kind: 'Moved in a year', trillions: '1,148', text: 'went through one US payment system, which only changes the balances of accounts.',
    note: 'Fedwire Funds Service in 2025.', source: 'Federal Reserve, January 2026', url: 'https://www.frbservices.org/resources/financial-services/wires/volume-value-stats/fedwire-funds-service-annual-statistics/' },
] as const;

export const AGE = { source: 'Hudson, 2018', url: 'https://michael-hudson.com/2018/04/palatial-credit-origins-of-money-and-interest/' } as const;

/** Why terms inside the Account matter: money in motion today. A daily flow. */
export const UNPROTECTED = {
  text: 'Over $1.4 trillion of currency trades a day settled with no protection if one side failed to pay.',
  source: 'BIS, for April 2025', url: 'https://www.bis.org/publ/qtrpdf/r_qt2606c.htm',
} as const;
