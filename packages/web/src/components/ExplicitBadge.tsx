import { Show } from "solid-js";

export default function ExplicitBadge(props: { explicit: boolean }) {
    return (
        <Show when={props.explicit}>
            <span class="explicit-badge" title="Explicit" aria-label="Explicit">E</span>
        </Show>
    );
}
