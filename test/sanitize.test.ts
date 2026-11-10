import { describe, expect, it } from "vitest";
import { parseSanitizerSettings } from "../src/config.js";
import { luhnValid, sanitizeText } from "../src/sanitize.js";

const settings = parseSanitizerSettings({});
const clean = (text: string, allowedEmails: string[] = []) => sanitizeText(text, { ...settings, allowedEmails });

describe("sanitizeText: credentials", () => {
  it("redacts key=value, JSON and connection-string secrets but keeps the key name", () => {
    const r = clean('password=hunter2 api_key: "abc123def" Server=sql01;User Id=svc;Password=P@ss;');
    expect(r.text).toBe('password=[REDACTED:secret] api_key: [REDACTED:secret] Server=sql01;User Id=svc;Password=[REDACTED:secret];');
    expect(r.redactions.secret).toBe(3);
  });

  it("redacts JSON-quoted keys", () => {
    expect(clean('{"client_secret": "s3cr3t-value", "user": "x"}').text).toBe('{"client_secret": [REDACTED:secret], "user": "x"}');
  });

  it("redacts PowerShell -Password and ConvertTo-SecureString literals", () => {
    const r = clean(`New-LocalUser -Name lab -Password 'Spring2026!'\n$s = ConvertTo-SecureString "Winter#1" -AsPlainText -Force`);
    expect(r.text).not.toMatch(/Spring2026|Winter#1/);
    expect(r.text).toContain("-Password [REDACTED:secret]");
  });

  it("redacts JWTs, bearer tokens and known API key formats", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const r = clean(`Authorization: Bearer abcdefghijklmnop1234\ntoken ${jwt}\nAKIAABCDEFGHIJKLMNOP ghp_${"a".repeat(36)}`);
    expect(r.text).toContain("Bearer [REDACTED:bearer_token]");
    expect(r.text).toContain("[REDACTED:jwt]");
    expect(r.redactions.api_key).toBe(2);
  });

  it("redacts private key blocks and URL credentials", () => {
    const r = clean("-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----\nhttps://admin:pa55@nas.lab.local/share");
    expect(r.text).toBe("[REDACTED:private_key]\nhttps://[REDACTED:url_credentials]@nas.lab.local/share");
  });
});

describe("sanitizeText: personal data", () => {
  it("redacts other people's emails but keeps the requestor's and allowed domains", () => {
    const r = sanitizeText("from student.one@gmail.com cc firstname.lastname@nscc.ca and helpdesk@it.example.edu", {
      ...parseSanitizerSettings({ TDX_SANITIZE_ALLOWED_EMAIL_DOMAINS: "it.example.edu" }),
      allowedEmails: ["firstname.lastname@nscc.ca"]
    });
    expect(r.text).toBe("from [REDACTED:email] cc firstname.lastname@nscc.ca and helpdesk@it.example.edu");
  });

  it("redacts Luhn-valid card numbers and SINs only", () => {
    const r = clean("card 4111 1111 1111 1111, not a card 4111 1111 1111 1112, SIN 046 454 286, SIN: 046454286, random 123 456 789");
    expect(r.text).toBe(
      "card [REDACTED:card_number], not a card 4111 1111 1111 1112, SIN [REDACTED:sin], SIN: [REDACTED:sin], random 123 456 789"
    );
  });

  it("redacts phone numbers and SSNs", () => {
    expect(clean("call (902) 555-0142 or +1 902-555-0199; SSN 123-45-6789").text).toBe(
      "call [REDACTED:phone] or [REDACTED:phone]; SSN [REDACTED:ssn]"
    );
  });

  it("redacts user names in profile paths, including escaped JSON paths", () => {
    const r = clean(String.raw`C:\Users\jdoe\AppData\x.log C:\\Users\\asmith\\vm.vhdx /home/student1/lab C:\Users\Public\Desktop`);
    expect(r.text).toBe(
      String.raw`C:\Users\[REDACTED:user_path]\AppData\x.log C:\\Users\\[REDACTED:user_path]\\vm.vhdx /home/[REDACTED:user_path]/lab C:\Users\Public\Desktop`
    );
  });

  it("redacts default W0 student IDs, and custom patterns replace the default", () => {
    expect(clean("student W0123456 failed").text).toBe("student [REDACTED:custom] failed");
    const custom = sanitizeText("A00123456 and W0123456", { ...parseSanitizerSettings({ TDX_REDACT_PATTERNS: "\\bA00\\d{6}\\b" }) });
    expect(custom.text).toBe("[REDACTED:custom] and W0123456");
    const none = sanitizeText("W0123456", { ...parseSanitizerSettings({ TDX_REDACT_PATTERNS: "" }) });
    expect(none.text).toBe("W0123456");
  });
});

describe("sanitizeText: leaves telemetry alone", () => {
  it("keeps IPs, GUIDs, MACs, HRESULTs, timestamps, versions and hostnames", () => {
    const telemetry = [
      "2026-11-09 14:22:01.123 ERROR Hyper-V VM 'LAB2B-W11-07' failed to start: 0x80070005 (E_ACCESSDENIED)",
      "VM ID 3f2504e0-4f89-11d3-9a0c-0305e82c3301 on host 10.20.30.40:2179, MAC 00-15-5D-01-02-03",
      "Event ID 3040 build 10.0.26100.2314 size 1073741824 bytes pid 4412 Ticks 638668451210000001", // Luhn-valid, 18 digits: not a card
      "Get-VM : Hyper-V was unable to find a virtual machine with name 'LAB2B'. FullyQualifiedErrorId : InvalidParameter"
    ].join("\n");
    const r = clean(telemetry);
    expect(r.text).toBe(telemetry);
    expect(r.redactions).toEqual({});
  });

  it("is idempotent: sanitizing twice changes nothing more", () => {
    const once = clean("password=x token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0 jo@x.com");
    const twice = clean(once.text);
    expect(twice.text).toBe(once.text);
    expect(twice.redactions).toEqual({});
  });
});

describe("luhnValid", () => {
  it("checks the Luhn digit", () => {
    expect(luhnValid("4111111111111111")).toBe(true);
    expect(luhnValid("4111111111111112")).toBe(false);
    expect(luhnValid("046454286")).toBe(true);
  });
});
