import { useState } from "react";
import { Icon } from "@iconify/react";
import { trpc } from "@/providers/trpc";
import { icons } from "@/lib/icons";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";

export default function MagicLogin() {
  const [email, setEmail] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");

  const requestMutation = trpc.magicAuth.requestMagicLink.useMutation({
    onSuccess: () => {
      setSubmitted(true);
      setError("");
    },
    onError: (err) => {
      setError(err.message || "Something went wrong. Please try again.");
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!email.trim()) {
      setError("Please enter your email address.");
      return;
    }
    requestMutation.mutate({ email: email.trim() });
  };

  return (
    <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-[#07161D] px-4">
      <div className="w-full max-w-sm rounded-[2px] border border-[#BDEAFF]/30 bg-[#0B1A21] p-8">
        <div className="flex flex-col items-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-[2px] bg-[#10242D]">
            <Icon
              icon={icons.radar2}
              width={22}
              height={22}
              className="text-[#83D6FA]"
            />
          </div>
          <h1 className="mt-4 text-center text-[18px] font-semibold text-white">
            AI Search IQ
          </h1>
          <p className="mt-1 text-center text-[12px] font-light text-[#BDEAFF]/70">
            Client portal sign-in
          </p>
        </div>

        {submitted ? (
          <div className="mt-8 flex flex-col items-center text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[#10242D]">
              <Icon
                icon={icons.mail}
                width={20}
                height={20}
                className="text-[#83D6FA]"
              />
            </div>
            <h2 className="mt-4 text-[15px] font-medium text-white">
              Check your inbox
            </h2>
            <p className="mt-2 text-[12px] font-light leading-relaxed text-[#BDEAFF]/70">
              We sent a sign-in link to{" "}
              <span className="text-[#83D6FA]">{email}</span>.<br />
              It is valid for 15 minutes.
            </p>
            <button
              onClick={() => {
                setSubmitted(false);
                setEmail("");
              }}
              className="mt-6 text-[12px] font-light text-[#83D6FA] underline underline-offset-2 transition-opacity hover:opacity-80"
            >
              Use a different email
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-8 space-y-4">
            <div className="space-y-2">
              <Label
                htmlFor="email"
                className="text-[12px] font-medium uppercase tracking-[0.04em] text-[#BDEAFF]/80"
              >
                Email address
              </Label>
              <Input
                id="email"
                type="email"
                autoComplete="email"
                placeholder="you@company.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="h-10 rounded-[2px] border-[#BDEAFF]/20 bg-[#10242D] text-sm text-white placeholder:text-[#BDEAFF]/30 focus-visible:border-[#83D6FA] focus-visible:ring-[#83D6FA]/20"
              />
            </div>

            {error && (
              <p className="flex items-center gap-1.5 text-[12px] font-light text-red-400">
                <Icon
                  icon={icons.dangerTriangle}
                  width={14}
                  height={14}
                />
                {error}
              </p>
            )}

            <Button
              type="submit"
              disabled={requestMutation.isPending}
              className="h-10 w-full rounded-[2px] bg-[#3289AE] text-sm font-medium text-white hover:bg-[#256B8C] disabled:opacity-50"
            >
              {requestMutation.isPending ? (
                <span className="flex items-center gap-2">
                  <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                  Sending…
                </span>
              ) : (
                "Email me a sign-in link"
              )}
            </Button>

            <p className="text-center text-[11px] font-light text-[#BDEAFF]/40">
              If you do not have access, contact your AI Search IQ account manager.
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
