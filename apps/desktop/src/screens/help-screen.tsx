import { Link } from 'react-router-dom';
import { ScreenHeader } from '../components/data-states';

/**
 * Help / Guide — an in-app explainer of what GIOS is and how to use it. Pure static guidance (no data
 * fetch), reachable from the nav and from the Getting Started card. Written for a first-time user.
 */

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="card p-5">
      <h2 className="text-base font-semibold text-ink">{title}</h2>
      <div className="mt-2 space-y-2 text-sm leading-relaxed text-ink-muted">{children}</div>
    </section>
  );
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-accent-soft text-xs font-semibold text-accent-ink">
        {n}
      </span>
      <div className="pt-0.5 text-sm leading-relaxed text-ink-muted">{children}</div>
    </div>
  );
}

const SCREEN_GUIDE: Array<{ group: string; items: Array<[string, string, string]> }> = [
  {
    group: 'Capture',
    items: [
      [
        'Inbox',
        '/inbox',
        'Paste or drop a link/note from anywhere; it’s saved instantly as a source.',
      ],
      [
        'Evidence Library',
        '/evidence',
        'Every captured source with its provenance and processing state.',
      ],
    ],
  },
  {
    group: 'Research',
    items: [
      ['Tracked Games', '/games', 'Add a game by name, dispatch research, open its cited dossier.'],
      [
        'Verifier Queue',
        '/verifier',
        'Open findings (contradictions, weak/stale claims) waiting for your call.',
      ],
      [
        'Market Radar',
        '/market',
        'Market signals + comparables, each with source, freshness, confidence.',
      ],
    ],
  },
  {
    group: 'Studio',
    items: [
      [
        'Projects',
        '/projects',
        'Register your Godot/Unity/Roblox folders; GIOS indexes them read-only.',
      ],
      ['Asset Library', '/assets', 'Your indexed assets, with licence + provenance.'],
      ['Code Library', '/code', 'Your indexed code modules + their capabilities.'],
      [
        'Inspiration Graph',
        '/inspiration',
        'Links a researched game’s ideas to your matching code/assets.',
      ],
    ],
  },
  {
    group: 'Admin',
    items: [
      [
        'Admin Settings',
        '/settings',
        'Provider status (is live AI enrichment on?) + the health dashboard.',
      ],
    ],
  },
];

export function HelpScreen() {
  return (
    <section className="mx-auto max-w-4xl">
      <ScreenHeader
        title="Guide"
        serves="HELP"
        purpose="What Game Intelligence OS is, and how to actually use it."
      />

      <div className="space-y-4">
        <Section title="What this is">
          <p>
            Game Intelligence OS turns the flood of games you spot — on a feed, a store, an article
            — into <span className="text-ink">trustworthy, source-cited dossiers</span>, and
            connects that external inspiration to your own engine projects. It’s deliberately not a
            chatbot that summarizes links: it preserves every source, separates facts from
            interpretation, and runs a harsh verifier so you can trust what it tells you.
          </p>
          <p className="text-ink-faint">
            The rule it’s built on: agents propose, <span className="text-ink">you approve</span> —
            and an unknown is always “NA with a reason,” never a confident guess.
          </p>
        </Section>

        <Section title="Research a game you saw — the main loop">
          <div className="space-y-3">
            <Step n={1}>
              Go to{' '}
              <Link to="/games" className="text-accent hover:text-accent-ink">
                Tracked Games
              </Link>
              , type the game’s name in <span className="text-ink">Research a new game</span>, and
              hit <span className="text-ink">Add &amp; research</span>. (Optionally paste the
              Instagram/X/ article link where you saw it — it’s kept as a source.) No store link
              needed.
            </Step>
            <Step n={2}>
              Agents dispatch: they broaden sources, compose a dossier, and adversarially verify it.
              Watch the <span className="text-ink">job indicator</span> (bottom-left of the nav) —
              when it settles, hit <span className="text-ink">Refresh</span> and the game’s dossier
              appears.
            </Step>
            <Step n={3}>
              Click <span className="text-ink">Open dossier</span>. Read the fields (see below),
              then <span className="text-ink">Approve</span> the version — or resolve any verifier
              findings first. You can re-run <span className="text-ink">Research</span> anytime to
              broaden it.
            </Step>
          </div>
          <p className="text-ink-faint">
            Alternative: paste a <span className="text-ink">Steam store link</span> into the capture
            bar at the top — it resolves the game and researches it automatically.
          </p>
        </Section>

        <Section title="Reading a dossier">
          <p>
            Every field carries a small trust cluster so you never have to take a value on faith:
          </p>
          <ul className="ml-1 space-y-1.5">
            <li>
              <span className="text-ink">fact vs interpretation</span> — facts come from sources;
              interpretations are the model’s read, labelled and kept in a separate lane.
            </li>
            <li>
              <span className="text-ink">confidence</span> +{' '}
              <span className="text-ink">source count</span> — how strongly it’s backed, and by how
              many sources (zero shows in alert colour).
            </li>
            <li>
              <span className="text-ink">NA · reason</span> — an unknown field always says why it’s
              unknown, never a blank.
            </li>
            <li>
              <span className="text-ink">verifier &amp; stale badges</span> — a
              contradiction/weak-claim verdict, and whether the value needs a refresh.
            </li>
          </ul>
          <p>
            Hover a field to reveal its review actions (approve / reject / mark NA / request source
            / refresh).
          </p>
        </Section>

        <Section title="Connect it to your own work (optional)">
          <p>
            In{' '}
            <Link to="/projects" className="text-accent hover:text-accent-ink">
              Projects
            </Link>
            , register a Godot/Unity/Roblox folder — GIOS indexes it{' '}
            <span className="text-ink">read-only</span> (it never changes your files). Then the{' '}
            <Link to="/inspiration" className="text-accent hover:text-accent-ink">
              Inspiration Graph
            </Link>{' '}
            proposes links from a researched game’s ideas to your matching code/assets — so an
            inspiration becomes a concrete “you already have this / you’d need to build this.”
          </p>
        </Section>

        <Section title="Live AI enrichment (keyless)">
          <p>
            Facts and the verifier work with no AI at all. The interpretive cells (player fantasy,
            lessons, opportunities) light up when AI enrichment is authorized — check the banner in{' '}
            <Link to="/settings" className="text-accent hover:text-accent-ink">
              Admin Settings
            </Link>
            . It runs through your Claude Code login (no API key). Until it’s on, those cells stay
            an honest NA.
          </p>
          <p className="text-ink-faint">
            Privacy: by default a source is local-only and its content never leaves your machine.
            Raise a source’s data boundary (in the Inbox) to let AI analyse it.
          </p>
        </Section>

        <Section title="Every screen, in one line">
          <div className="space-y-4">
            {SCREEN_GUIDE.map((g) => (
              <div key={g.group}>
                <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wider text-ink-faint">
                  {g.group}
                </div>
                <div className="overflow-hidden rounded-lg border border-border">
                  {g.items.map(([label, to, desc], i) => (
                    <Link
                      key={to}
                      to={to}
                      className={`flex items-baseline gap-3 px-3 py-2 transition-colors hover:bg-surface-overlay/40 ${
                        i > 0 ? 'border-t border-border' : ''
                      }`}
                    >
                      <span className="w-32 shrink-0 text-sm text-accent">{label}</span>
                      <span className="text-xs text-ink-muted">{desc}</span>
                    </Link>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Section>
      </div>
    </section>
  );
}
