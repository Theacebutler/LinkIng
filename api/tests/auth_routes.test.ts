import { describe, expect, test } from "bun:test";
import { login, register } from "../handlers/auth";
import { extractCookie, getSetCookies } from "./testAuth";

const TEST_USER = `test-user-${Math.random().toString(36).substring(7)}`

describe("TEST: register new user", async () => {
  const mockRequest: Request = new Request(
    "http://localhost:3000/api/users/register/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: TEST_USER,
      password: "test-password"
    })
  })
  test("TEST register", async () => {
    const res = await register(mockRequest)
    const data = await res.json() as { message: string; userId?: number, error?: string | unknown };
    expect(res.ok).toBe(true);
    expect(res.status).toBe(201);
    // test the data.message output
    expect(data.userId).toBeDefined();
    expect(data.error).toBeUndefined();
  })

  test("TEST register with existing username", async () => {
    const mockRequest: Request = new Request(
      "http://localhost:3000/api/users/register/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: TEST_USER,
        password: "test-password"
      })
    })
    const res = await register(mockRequest)
    // this will log the user in
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
  })

  test("TEST register with short password", async () => {
    const mockRequest: Request = new Request(
      "http://localhost:3000/api/users/register/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: TEST_USER,
        password: "spass"
      })
    })
    const res = await register(mockRequest)
    expect(res.status).toBe(400);
  })
})

describe("TEST login", async () => {
  test("TEST login with valid credentials", async () => {
    const mockRequest: Request = new Request(
      "http://localhost:3000/api/users/login/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: TEST_USER,
        password: "test-password"
      })
    })
    const res = await login(mockRequest)
    const data = await res.json() as { user: { username: string }, tokenType: string, expiresIn: number };
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(data.user.username).toBe(TEST_USER);
    expect(data.tokenType).toBeDefined();
    expect(data.expiresIn).toBe(900);
    // Tokens arrive as HttpOnly cookies, never in the body
    expect((data as any).accessToken).toBeUndefined();
    expect((data as any).refreshToken).toBeUndefined();
    expect(extractCookie(res, "accessToken")).toBeDefined();
    expect(extractCookie(res, "refreshToken")).toBeDefined();
    const setCookies = getSetCookies(res).join(" ");
    expect(setCookies).toContain("HttpOnly");
    expect(setCookies).toContain("SameSite=Lax");
  });
  test("TEST login with invalid credentials", async () => {
    const mockRequest: Request = new Request(
      "http://localhost:3000/api/users/register/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: TEST_USER,
        password: "not-a-valid-password"
      })
    })
    const res = await login(mockRequest)
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
  })
});
