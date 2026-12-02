// Compile-time checks. A false condition fails typecheck, so contract drift cannot ship.
export type Assert<TCondition extends true> = TCondition;

/** True when each type is assignable to the other. */
export type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
