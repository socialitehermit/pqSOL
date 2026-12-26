# PQSOL Website & Subdomain Product Rules

Every page on `pqsol.xyz` and every standalone product on `*.pqsol.xyz` MUST follow these rules.

## 1. Shared PQSOL Chrome vs. Product Websites
- **Top header & bottom footer stay PQSOL:** The shared white top navigation bar (top-left `PQSOL` logo, main links, Jump, live Slot, Connect Wallet) and the bottom-left footer logo NEVER swap to an ecosystem app logo.
- **Each subdomain owns everything underneath the header:** Every ecosystem product (`lattice`, `torus`, `stake`, `pqns`, `basis`, `locus`, `latch`, `pqscan`, `pqnode`) renders its own product sub-bar (its own logo, name, and internal page/view tabs) and its own full visual world underneath the shared white PQSOL header.

## 2. Canonical Cross-Subdomain Routing (Zero Host Bleed)
- Never leave relative links (`/network`, `/markets`, `/bridge`, `/wallet`, `/explorer`, `/docs`, `/launchpad`, `/schedules`, `/names`, `/stake`) pointing to another product on a subdomain host.
- Canonical host map on `pqsol.xyz`:
  - Main site & Ecosystem: `https://pqsol.xyz/` and `https://pqsol.xyz/ecosystem`
  - Lattice Wallet: `https://lattice.pqsol.xyz/wallet`
  - TorusBridge: `https://torus.pqsol.xyz/bridge`
  - StakePQ: `https://stake.pqsol.xyz/`
  - PQNS: `https://pqns.pqsol.xyz/names`
  - BasisDEX: `https://basis.pqsol.xyz/markets`
  - LocusPad: `https://locus.pqsol.xyz/launchpad`
  - Latch: `https://latch.pqsol.xyz/schedules`
  - PQScan: `https://pqscan.pqsol.xyz/explorer`
  - PQNode: `https://pqnode.pqsol.xyz/network`
  - Docs: `https://docs.pqsol.xyz/`
- Express redirects mismatched app paths on subdomains (`302`) to their canonical host so URLs like `lattice.pqsol.xyz/network#reserves` never render.

## 3. Layout Discipline (No Conga Lines, No Dead Side Margins)
- **Primary action fits in one desktop viewport (`1366×900`):** Never stack 6–8 panels vertically into a 2,500px receipt when the app can use internal tabs or sub-pages.
- **Use horizontal space intentionally:** Avoid ultra-narrow centered columns (`< 520px`) with 400px+ of empty side void unless the entire view fits above the fold with zero scroll. Prefer balanced 2-column workspaces (`1080px–1240px` max-width) or clean tabbed views (`Bridge | Claim | Transfers | Reserves`, `Wallet | Signature Lab | Security`, `Register | My Names | Directory`).
- **No nested cards:** Never put bordered cards inside bordered cards inside bordered cards. Use flat dividers, spacing, and typography for hierarchy.
- **No cookie-cutter templates:** Never reuse the same hero-banner + 4-KPI-box + 2-column-card scaffold across multiple products. Each product matches its use case (trading terminal, swap/bridge desk, companion wallet, consumer name search, staking portal, data-dense explorer, ops console).

## 4. Visual Craft Floor (Anti-Slop)
- **No eyebrow kickers above headings:** Let headings carry their own weight. Delete uppercase monospace label pills above `<h1>`.
- **No gradient text:** Emphasize with weight, size, and contrast.
- **No decorative glows or halos:** No radial neon blobs behind bridge widgets or zero-offset colored glows on buttons.
- **No decorative section numbers (`01 / 02 / 03`)** unless sequence order is required for the task.
- **No monospace as a costume:** Use monospace only for addresses, hashes, numbers, slot counts, and code.
- **Text must fit its container:** Verify `scrollWidth <= clientWidth` on all visible text elements, buttons, tabs, and badges at `1366×900` and `390×844`.

## 5. Human Copy (Zero Jargon Slop / Zero Neuralese)
- Write for the person using the app, not a compiler reading a whitepaper.
- Keep deep protocol internals (`NameRecord PDA`, `PQNAME02 · 122 B`, `PBKDF2 600,000 iterations`, `SIMD-0772`, `edge-bridge::ReleaseToEdgenet`, `7,000 bps`) in `https://docs.pqsol.xyz`, not dumped into main app forms and landing screens.
- Active voice, short sentences, zero em-dashes, zero adverbs, zero marketing filler.
- Buttons name the exact action (`Create wallet`, `Bridge PQSOL`, `Delegate stake`, `Search`).

## 6. Mandatory QC Before Shipping Any UI Change
1. Run the frontend layout audit (overflow, clipped text, console errors) on modified frontend files.
2. Run Playwright across every affected live URL at desktop (`1366×900`) and mobile (`390×844`) checking:
   - `HTTP 200`, `0` console errors, `0` uncaught page errors, `0` broken images
   - `desktopOverflow === 0` and `mobileOverflow === 0`
   - `clippedTextCount === 0` (`scrollWidth <= clientWidth` on visible text elements)
   - `footerLogo === 'PQSOL'` and `headerLogo === 'PQSOL'`
   - Zero cross-product relative links on subdomains
3. Visually inspect **full-page screenshots** (`full_page=True`) — never inspect only the top fold.
4. Run `cd ./backend && node --test` whenever `server.js` or backend routes change.
