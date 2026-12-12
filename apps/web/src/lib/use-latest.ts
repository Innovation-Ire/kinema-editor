import { useRef } from "react";

/* Handlers memoised elements call. They read the latest render's closures
   through a ref, so the elements don't change when a handler's identity
   does. */
export function useLatest<T>(value: T) {
	const ref = useRef(value);
	ref.current = value;
	return ref;
}
