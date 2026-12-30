// A list row's "more" menu (artifacts, the home page's apps).
import { type ReactNode, useEffect, useRef } from "react";
import { Icon } from "./icons.tsx";

/** A popover menu under its button (native popover: Escape and a click outside close it, focus returns to the button). */
export function RowMenu({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  const menuRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const menu = menuRef.current!, btn = btnRef.current!; // mounted
    const unlisten = () => {
      removeEventListener("scroll", hide, true);
      removeEventListener("resize", hide);
    };
    function hide() {
      if (menu.isConnected && menu.matches(":popover-open")) menu.hidePopover();
      else unlisten();
    }
    // Placed before it shows (under the button, right edges lined up), flipped above if there's no room below.
    const before = (e: Event) => {
      if ((e as ToggleEvent).newState !== "open") return;
      const r = btn.getBoundingClientRect();
      menu.style.right = `${Math.max(8, document.documentElement.clientWidth - r.right)}px`;
      menu.style.top = `${r.bottom + 4}px`;
    };
    const toggle = (e: Event) => {
      if ((e as ToggleEvent).newState !== "open") return unlisten();
      const r = btn.getBoundingClientRect();
      if (r.bottom + 4 + menu.offsetHeight > innerHeight) menu.style.top = `${Math.max(8, r.top - 4 - menu.offsetHeight)}px`;
      addEventListener("scroll", hide, true); // placed once: it closes rather than drift away from its row
      addEventListener("resize", hide);
      menu.querySelector<HTMLElement>("button, a")?.focus();
    };
    // Closed before the item acts, so a confirm() or a file picker isn't drawn over an open menu.
    const click = (e: Event) => void ((e.target as Element).closest("button, a") && hide()); // a click lands on an element
    // Tabbing out of it closes it too, so it doesn't sit over the rows focus moved on to.
    const menuOut = (e: FocusEvent) => void (e.relatedTarget && !menu.contains(e.relatedTarget as Node) && e.relatedTarget !== btn && hide());
    const btnOut = (e: FocusEvent) => void (e.relatedTarget && !menu.contains(e.relatedTarget as Node) && hide());
    menu.addEventListener("beforetoggle", before);
    menu.addEventListener("toggle", toggle);
    menu.addEventListener("click", click, true);
    menu.addEventListener("focusout", menuOut);
    btn.addEventListener("focusout", btnOut);
    return () => {
      unlisten(); // a row that goes (deleted) takes its listeners with it
      menu.removeEventListener("beforetoggle", before);
      menu.removeEventListener("toggle", toggle);
      menu.removeEventListener("click", click, true);
      menu.removeEventListener("focusout", menuOut);
      btn.removeEventListener("focusout", btnOut);
    };
  }, []);
  return (
    <>
      <button className="icon-btn row-more" type="button" title="More actions" aria-label={`More actions for ${label}`} popoverTarget={id} ref={btnRef}><Icon name="more" /></button>
      <div id={id} className="menu" popover="" ref={menuRef}>{children}</div>
    </>
  );
}
