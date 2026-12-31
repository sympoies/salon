import { useEffect, useState } from "react";
import { isPhoneTier } from "./phoneTier.ts";

/** Follow the dashboard body tier by default. */
export function usePhoneLayout(rule = isPhoneTier): boolean {
  const [phone, setPhone] = useState(rule);
  useEffect(() => {
    const update = () => setPhone(rule());
    const pointer = window.matchMedia?.("(pointer: coarse)");
    window.addEventListener("resize", update);
    window.addEventListener("orientationchange", update);
    pointer?.addEventListener("change", update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
      pointer?.removeEventListener("change", update);
    };
  }, [rule]);
  return phone;
}
