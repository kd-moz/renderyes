import { createContext, useContext, useRef } from "react";
import { useView } from "./provider.js";

/**
 * Actions: what a visitor does from a rendered component, carried back to the
 * host.
 *
 * Composition is read-only and stays so. A plan names components and binds
 * data to them; it never names what a press does. What a press does is
 * declared by the host on the component (`actions` in `defineView` /
 * `defineHostComponent`), raised by the host's own component code through
 * `useViewAction`, and received by the host through `onAction` on the
 * provider or the surface. Nothing in between interprets it: the name and
 * context arrive exactly as the component raised them, stamped with which
 * surface and which component instance they came from.
 *
 * Why a hook rather than an injected prop: a prop named `act` (or anything
 * else) would collide with a host prop of the same name silently, and a
 * component rendered in an old turn — a surface the host keeps on screen
 * after composing again — still has to reach the processor that drew it, not
 * the live one. The context is provided per rendered instance, so both hold.
 */

/** One action as the host receives it. */
export interface ViewAction {
  /** The name the component raised, one of its declared `actions`. */
  name: string;
  /** The surface the component was rendered in. */
  surfaceId: string;
  /** The plan node (component instance) that raised it. */
  sourceComponentId: string;
  /** ISO 8601, when the visitor acted. */
  timestamp: string;
  /** What the component attached: ids, chosen values. Plain JSON, never rows the host did not put there. */
  context: Record<string, unknown>;
}

export type ViewActionListener = (action: ViewAction) => void | Promise<void>;

/** What a component calls to raise one of its declared actions. */
export type RaiseViewAction = (
  name: string,
  context?: Record<string, unknown>,
) => Promise<void>;

interface ActionDispatch {
  componentId: string;
  declared: ReadonlySet<string>;
  dispatch: (payload: unknown) => Promise<void>;
}

export const ActionDispatchContext = createContext<ActionDispatch | null>(null);

// Once per component and name for the page's lifetime: an undeclared name is
// a registration fact, and repeating it on every press buries it.
const warnedUndeclared = new Set<string>();

/**
 * Raises one of the component's declared actions.
 *
 * Outside a registered component — in the host's own chrome, say — there is
 * no surface to raise from, and the returned function says so by throwing
 * when called rather than by sending an action nothing can attribute.
 * An undeclared name is dropped with one console warning, never sent: the
 * catalog published to the server lists the component's actions, and a name
 * that is not on it would arrive at the host as a press it never agreed to
 * receive.
 */
export function useViewAction(): RaiseViewAction {
  const dispatch = useContext(ActionDispatchContext);
  return async (name, context = {}) => {
    if (dispatch === null) {
      throw new Error(
        "useViewAction must be called from a component registered with defineView " +
          "or defineHostComponent: only a rendered component has a surface to raise an action from.",
      );
    }
    if (!dispatch.declared.has(name)) {
      const key = `${dispatch.componentId}\u0000${name}`;
      if (!warnedUndeclared.has(key)) {
        warnedUndeclared.add(key);
        console.warn(
          `[renderyes] ${dispatch.componentId} raised action "${name}", which it does not declare. ` +
            `Add it to the component's \`actions\` so the published catalog says the component can do it. ` +
            `The action was dropped.`,
        );
      }
      return;
    }
    await dispatch.dispatch({ event: { name, context } });
  };
}

/**
 * The listener every surface's message processor is built with: the
 * surface's own `onAction`, then the provider's. Held in a ref so a host
 * passing a fresh arrow function each render does not rebuild the processor
 * — which would re-create every surface and drop the component state behind
 * every press.
 */
export function useActionListener(
  own?: ViewActionListener,
): (action: ViewAction) => Promise<void> {
  const { config } = useView();
  const latest = useRef<{ own?: ViewActionListener; shared?: ViewActionListener }>({});
  latest.current = { own, shared: config.onAction };
  const stable = useRef<((action: ViewAction) => Promise<void>) | null>(null);
  if (stable.current === null) {
    stable.current = async (action) => {
      const { own: current, shared } = latest.current;
      await current?.(action);
      await shared?.(action);
    };
  }
  return stable.current;
}
