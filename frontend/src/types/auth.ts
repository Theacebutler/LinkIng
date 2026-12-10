export interface SessionUser {
  id: number;
  username: string;
  kind: "password" | "google" | "device";
  email: string | null;
  hasPassword: boolean;
  linkedGoogle: boolean;
}
