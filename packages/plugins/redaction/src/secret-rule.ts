export interface SecretRule {
  id: string;
  regex: RegExp;
  secretGroup: number;
  entropy: number;
  keywords: string[];
  /** The shortest secret; 6 when it is left out. */
  minLength?: number;
  /** A last look at what was found, with the text around it. */
  accept?: (text: string, start: number, end: number) => boolean;
}
