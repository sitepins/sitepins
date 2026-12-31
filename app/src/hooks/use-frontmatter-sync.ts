import { CollabBase } from "@/contexts/collab-base-context";
import { TState } from "@/types";
import { Dispatch, SetStateAction, useEffect, useRef } from "react";

type StateSetter = Dispatch<SetStateAction<TState | undefined>>;

/** Shares the editor's frontmatter through the collaborative room. */
export function useFrontmatterSync(
  collab: CollabBase,
  state: TState | undefined,
  setState: StateSetter,
  saved: TState | undefined,
  setBaseline: StateSetter,
  onDraftDiscarded: () => void,
) {
  const stateRef = useRef(state);
  const savedRef = useRef(saved);

  useEffect(() => {
    stateRef.current = state;
    savedRef.current = saved;
  });

  useEffect(() => {
    const replaceBaseline = (data: TState["data"]) =>
      setBaseline((prev) =>
        prev ? { ...prev, data: structuredClone(data) } : prev,
      );

    collab.setFrontmatterBridge({
      read: () => stateRef.current?.data,
      readSaved: () => {
        const current = savedRef.current;
        return (
          current && { data: current.data, body: current.page_content ?? "" }
        );
      },
      apply: (data, savedData) => {
        setState((prev) => (prev ? { ...prev, data } : prev));
        if (savedData) replaceBaseline(savedData as TState["data"]);
      },
      discard: (savedData) => {
        replaceBaseline(savedData as TState["data"]);
        onDraftDiscarded();
      },
    });
    return () => collab.setFrontmatterBridge(null);
  }, [collab, setState, setBaseline, onDraftDiscarded]);

  useEffect(() => {
    if (state?.data) collab.pushFrontmatter(state.data);
  }, [collab, state?.data]);
}
