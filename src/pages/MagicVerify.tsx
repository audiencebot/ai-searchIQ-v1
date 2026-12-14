import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { Icon } from "@iconify/react";
import { trpc } from "@/providers/trpc";
import { icons } from "@/lib/icons";
import { Button } from "@/components/ui/button";

export default function MagicVerify() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token") ?? "";
  const calledRef = useRef(false);
  const [localError, setLocalError] = useState("");

  const verifyMutation = trpc.magicAuth.verifyMagicLink.useMutation({
    onSuccess: (data) => {
      if (data.ok && data.redirect) {
        window.location.assign(data.redirect);
      } else {
        setLocalError(data.error ?? "invalid_or_expired");
      }
    },
    onError: (err) => {
      setLocalError(err.message || "invalid_or_expired");
    },
  });

  useEffect(() => {
    if (!token) {
      setLocalError("invalid_or_expired");
      return;
    }
    if (calledRef.current) return;
    calledRef.current = true;
    verifyMutation.mutate({ token });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  if (!token) {
    return (
      <ErrorState message="The sign-in link is missing or malformed." />
    );
  }

  if (verifyMutation.isPending) {
    return (
      <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-[#07161D] px-4">
        <div className="flex flex-col items-center text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-[#BDEAFF]/20 border-t-[#83D6FA]" />
          <p className="mt-4 text-[13px] font-light text-[#BDEAFF]/80">
            Verifying your sign-in link…
          </p>
        </div>
      </div>
    );
  }

  if (localError || verifyMutation.isError) {
    return (
      <ErrorState
        message="This sign-in link is invalid or has expired."
        showRetry
      />
    );
  }

  // Success — redirect is already handled in onSuccess, but show a brief state
  // in case the assign hasn't fired yet.
  return (
    <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-[#07161D] px-4">
      <div className="flex flex-col items-center text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[#10242D]">
          <Icon
            icon={icons.checkCircle}
            width={20}
            height={20}
            className="text-[#83D6FA]"
          />
        </div>
        <p className="mt-4 text-[13px] font-light text-[#BDEAFF]/80">
          Signed in. Redirecting…
        </p>
      </div>
    </div>
  );
}

function ErrorState({
  message,
  showRetry = false,
}: {
  message: string;
  showRetry?: boolean;
}) {
  return (
    <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-[#07161D] px-4">
      <div className="w-full max-w-sm rounded-[2px] border border-[#BDEAFF]/20 bg-[#0B1A21] p-8 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[#10242D] mx-auto">
          <Icon
            icon={icons.dangerTriangle}
            width={20}
            height={20}
            className="text-red-400"
          />
        </div>
        <h2 className="mt-4 text-[15px] font-medium text-white">
          Could not sign in
        </h2>
        <p className="mt-2 text-[12px] font-light leading-relaxed text-[#BDEAFF]/70">
          {message}
        </p>
        {showRetry && (
          <Button
            asChild
            className="mt-6 h-10 rounded-[2px] bg-[#3289AE] text-sm font-medium text-white hover:bg-[#256B8C]"
          >
            <a href="/login">Request a new link</a>
          </Button>
        )}
      </div>
    </div>
  );
}
