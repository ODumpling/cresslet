// The marketing site's header and footer, shared by the pages logged-out visitors see (landing, login). No sidebar.
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Icon, SrOnly } from "./icons.tsx";

export const Ext = ({ href, children, className }: { href: string; children: ReactNode; className?: string }) => (
  <a className={className} href={href} target="_blank" rel="noopener">{children}<SrOnly> (opens in a new tab)</SrOnly></a>
);

/** `actions`: the buttons at the right (the page's own: log in, start building). */
export const SiteNav = ({ actions }: { actions: ReactNode }) => (
  <header className="site-nav" id="site-nav">
    <Link className="site-brand" to="/"><Icon name="logo" className="brand-mark" /><span>Cresslet</span></Link>
    <nav className="site-links" aria-label="Site">
      <Ext href="https://github.com/ODumpling/cresslet#docs">Docs</Ext>
      <Ext href="https://github.com/ODumpling/cresslet-cli">CLI</Ext>
      <Ext href="https://github.com/ODumpling/cresslet">GitHub</Ext>
    </nav>
    <div className="spacer" />
    {actions}
  </header>
);

export const SiteFoot = () => (
  <footer className="l-foot">
    <span className="site-brand small"><Icon name="logo" className="brand-mark" />Cresslet</span>
    <span className="muted small">MIT licensed</span>
    <span className="spacer" />
    <Ext href="https://github.com/ODumpling/cresslet/blob/main/docs/api.md">API</Ext>
    <a href="/llms.txt">llms.txt</a>
    <Ext href="https://github.com/ODumpling/cresslet-container">Runtime</Ext>
    <Ext href="https://github.com/ODumpling/cresslet">GitHub</Ext>
  </footer>
);
