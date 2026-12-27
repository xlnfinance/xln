/** Plain data only: model.ts imports this file, so it must not import a value back. */
export const OPUS_INSTALL_VARIANTS = [
  {
    id: 'A2',
    label: 'A2 (Opus 5.6)',
    author: 'Opus 5.6',
    title: 'Install on the left, the machine on the right',
    rationale:
      'I wanted the command and the picture of what it starts on the same screen. Pick your device and the drawing follows: who delivers the interface, what connects it to the engine, and what runs where. Everything longer than a sentence waits in the notes below.',
    pros: [
      'Your system is detected, so the right command and download are the first things you see.',
      'The drawing puts the code source outside your device, which shows the web risk without a warning paragraph.',
      'One table lists every build with its size and a checksum you can copy.',
    ],
    cons: [
      'The drawing takes half of the first screen, and people who only want the file do not need it.',
      'On a phone the drawing falls below the install box, so the two are no longer seen together.',
      'Steps for opening unsigned test builds sit in the notes, one click away.',
    ],
  },
  {
    id: 'B2',
    label: 'B2 (Opus 5.6)',
    author: 'Opus 5.6',
    title: 'A ladder of four steps, by how much you trust',
    rationale:
      'Most people do not choose a platform, they choose how much they are about to risk. So I ordered the page by trust: look around on the web, use a pinned app daily, run your own node, then share control. Each step has its real download and a one-line diagram of what changed.',
    pros: [
      'Answers “which one is for me?” before asking about operating systems.',
      'The same small diagram repeats on every step, so the one part that changed stands out.',
      'Technical facts open per step and stay out of the way until then.',
    ],
    cons: [
      'The longest of my three pages, and the recommended node is the third step. A copy button at the top makes up for it.',
      'A ladder suggests that everyone should climb. Many people are fine on step 2 for good.',
      'Desktop, extension and phone share one step although they differ in how long they stay awake.',
    ],
  },
  {
    id: 'C2',
    label: 'C2 (Opus 5.6)',
    author: 'Opus 5.6',
    title: 'A quiet catalog and one cutaway of all six modes',
    rationale:
      'I treated the page as a reference: one column, thin lines, no cards competing for attention. The installer shows one way at a time. Below it, all six modes are cut open side by side, so an engineer can compare code origin, R-Adapter and uptime without opening anything.',
    pros: [
      'The calmest first screen: one row of tabs and the commands for that choice.',
      'The only version where all six modes can be compared in one look.',
      'Each way to install has its own link, so documentation can point straight at it.',
    ],
    cons: [
      'Gives little guidance: you should already know whether you want a console, an app or a browser.',
      'The cutaway is dense, and on a phone it becomes a list that you scroll through.',
      'Builds for other platforms stay hidden behind their tabs.',
    ],
  },
] as const;
