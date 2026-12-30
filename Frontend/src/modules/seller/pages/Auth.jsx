import { useMemo, useState, useEffect } from "react";
import { useLocation, useNavigate, Link } from "react-router-dom";
import { ArrowRight, ArrowLeft, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { useCompanyName } from "@food/hooks/useCompanyName";
import { setAuthData } from "@food/utils/auth";
import { useAuth } from "@core/context/AuthContext";
import { sellerApi } from "../services/sellerApi";
import { registerWebPushForCurrentModule } from "@food/utils/firebaseMessaging";
import { loadBusinessSettings, getCachedSettings } from "@common/utils/businessSettings"

const DEFAULT_COUNTRY_CODE = "+91";
const OTP_LENGTH = 4;
const RESEND_WAIT_SECONDS = 30;

export default function SellerAuth() {
  const navigate = useNavigate();
  const location = useLocation();
  const { login } = useAuth();
  const companyName = useCompanyName();
  const [step, setStep] = useState("phone");
  const [authMode, setAuthMode] = useState("login");
  const [isLoading, setIsLoading] = useState(false);
  const [phone, setPhone] = useState(() => sessionStorage.getItem("sellerAuthPhone") || "");
  const [otp, setOtp] = useState("");
  const [otpPhone, setOtpPhone] = useState("");
  const [logoUrl, setLogoUrl] = useState(() => getCachedSettings()?.logo?.url || null)
  const [keyboardInset, setKeyboardInset] = useState(0)
  const [resendIn, setResendIn] = useState(0);

  useEffect(() => {
    if (resendIn <= 0) return undefined;
    const timer = setTimeout(() => setResendIn((seconds) => seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendIn]);

  useEffect(() => {
    const fetchSettings = async () => {
      try {
        const settings = await loadBusinessSettings()
        if (settings?.logo?.url) setLogoUrl(settings.logo.url)
      } catch (e) {}
    }
    fetchSettings()
  }, [])

  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return undefined

    const updateKeyboardInset = () => {
      const viewport = window.visualViewport
      const inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
      setKeyboardInset(inset > 0 ? inset : 0)
    }

    updateKeyboardInset()
    window.visualViewport.addEventListener("resize", updateKeyboardInset)
    window.visualViewport.addEventListener("scroll", updateKeyboardInset)

    return () => {
      window.visualViewport.removeEventListener("resize", updateKeyboardInset)
      window.visualViewport.removeEventListener("scroll", updateKeyboardInset)
    }
  }, [])



  const nextSellerPath =
    typeof location.state?.from === "string" &&
    location.state.from.startsWith("/seller")
      ? location.state.from
      : "/seller";

  const maskedPhone = useMemo(() => {
    if (phone.length < 4) return `${DEFAULT_COUNTRY_CODE} ${phone}`;
    return `${DEFAULT_COUNTRY_CODE} ${phone.slice(0, 2)}******${phone.slice(-2)}`;
  }, [phone]);

  const validatePhone = (value) => {
    const digits = String(value || "").replace(/\D/g, "");
    if (digits.length !== 10) return "Enter a valid 10-digit mobile number";
    if (!["6", "7", "8", "9"].includes(digits[0])) return "Enter a valid Indian mobile number";
    return "";
  };

  const handleSendOtp = async () => {

    const validation = validatePhone(phone);
    if (validation) {
      toast.error(validation);
      return;
    }

    try {
      setIsLoading(true);
      const fullPhone = `${DEFAULT_COUNTRY_CODE} ${phone}`.trim();
      const response = await sellerApi.requestOtp(fullPhone, authMode);
      const payload = response?.data?.result || response?.data?.data || response?.data || {};
      const devOtp = payload?.otp || null;
      const deliveryMode = payload?.deliveryMode || "sms";
      const resolvedPhone = String(payload?.phone || fullPhone).trim();

      toast.success("OTP sent to your seller number.");
      setOtpPhone(resolvedPhone);
      setOtp("");
      setStep("otp");
      setResendIn(RESEND_WAIT_SECONDS);
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to send OTP");
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerifyOtp = async () => {
    const code = String(otp || "").replace(/\D/g, "").slice(0, 4);
    if (code.length !== 4) {
      toast.error("Enter the 4-digit OTP");
      return;
    }

    try {
      setIsLoading(true);
      const verifyPhone = String(otpPhone || `${DEFAULT_COUNTRY_CODE} ${phone}`.trim()).trim();
      let fcmToken = null;
      let platform = "web";
      try {
        if (window.flutter_inappwebview?.callHandler) {
          platform = "mobile";
          for (const handler of ["getFcmToken", "getFCMToken", "getPushToken", "getFirebaseToken"]) {
            const token = await window.flutter_inappwebview.callHandler(handler, { module: "seller" });
            if (typeof token === "string" && token.trim()) {
              fcmToken = token.trim();
              break;
            }
          }
        } else if (window.MobileApp?.getFcmToken) {
          platform = "mobile";
          fcmToken = String(await Promise.resolve(window.MobileApp.getFcmToken()) || "").trim() || null;
        } else {
          fcmToken = localStorage.getItem("fcm_web_registered_token_seller") || null;
        }
      } catch (error) {
        console.warn("Unable to read seller FCM token during login", error);
      }
      const response = await sellerApi.verifyOtp(verifyPhone, code, fcmToken, platform);
      const data = response?.data?.result || response?.data?.data || response?.data || {};
      const accessToken = data?.accessToken || data?.token;
      const refreshToken = data?.refreshToken || null;
      const sellerUser = data?.seller || data?.user || data?.data?.seller || data?.data?.user;

      if (!accessToken) {
        throw new Error("Login succeeded but no access token was returned");
      }

      setAuthData("seller", accessToken, sellerUser, refreshToken);

      login({
        ...sellerUser,
        name:
          sellerUser?.name ||
          "Seller",
        shopName:
          sellerUser?.shopName ||
          sellerUser?.name ||
          "Store",
        phone:
          sellerUser?.phone ||
          `${DEFAULT_COUNTRY_CODE} ${phone}`.trim(),
        email: sellerUser?.email || "",
        token: accessToken,
        role: "seller",
      });
      // Access token is now stored, so web/native FCM registration can persist this device.
      await registerWebPushForCurrentModule("/seller").catch((error) => {
        console.warn("Seller FCM registration after login failed", error);
      });

      const isApproved = sellerUser?.approved !== false && (!sellerUser?.approvalStatus || sellerUser?.approvalStatus === "approved");

      toast.success(
        !isApproved
          ? "OTP verified. Continue your seller setup."
          : "Seller login successful",
      );

      if (!isApproved) {
        if (sellerUser?.onboardingSubmitted) {
          navigate("/seller/pending");
        } else {
          navigate("/seller/onboarding");
        }
      } else {
        navigate(nextSellerPath);
      }
    } catch (error) {
      toast.error(error?.response?.data?.message || error?.message || "OTP verification failed");
    } finally {
      setIsLoading(false);
    }
  };

  const isSubmitDisabled =
    isLoading ||
    (step === "phone" && phone.length !== 10) ||
    (step === "otp" && otp.length !== 4);

  const isRegister = authMode === "register";

  const handleSubmit = (e) => {
    e.preventDefault();
    if (isSubmitDisabled) return;
    if (step === "phone") handleSendOtp();
    else handleVerifyOtp();
  };

  return (
    <div
      className="min-h-[100dvh] bg-slate-50 flex flex-col font-sans"
      style={{ paddingBottom: keyboardInset ? `${keyboardInset + 24}px` : undefined }}
    >
      <header className="bg-[#11843b] px-6 pt-10 pb-20 text-center text-white shrink-0">
        <div className="mx-auto h-20 w-20 overflow-hidden rounded-2xl bg-white shadow-lg">
          <img
            src={logoUrl || "/minutekart-logo.jpg"}
            alt={companyName}
            // The bundled logo is a full poster: zoom in on its symbol, the text is unreadable this small.
            className={logoUrl ? "h-full w-full object-contain p-1.5" : "h-full w-full origin-top scale-[1.8]"}
          />
        </div>
        <p className="mt-3 text-xl font-bold leading-tight">{companyName}</p>
        <p className="mt-0.5 text-sm font-medium text-white/85">Seller Partner</p>
      </header>

      <main className="relative -mt-12 mx-auto w-full max-w-[440px] px-4 shrink-0">
        <form
          onSubmit={handleSubmit}
          className="rounded-3xl border border-slate-100 bg-white p-6 shadow-xl shadow-slate-900/5"
        >
          {step === "phone" ? (
            <>
              <h1 className="text-center text-2xl font-bold text-slate-900">
                {isRegister ? "Create your account" : "Welcome back"}
              </h1>
              <p className="mt-1 text-center text-sm text-slate-500">
                {isRegister ? "Register your store with your mobile number" : "Login to manage your store"}
              </p>

              <div className="mt-6 grid grid-cols-2 rounded-xl bg-slate-100 p-1">
                {[
                  ["login", "Login"],
                  ["register", "Register"],
                ].map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={authMode === mode}
                    onClick={() => setAuthMode(mode)}
                    className={`rounded-lg py-2.5 text-sm font-semibold transition-colors ${
                      authMode === mode
                        ? "bg-white text-[#11843b] shadow-sm"
                        : "text-slate-500 hover:text-slate-800"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <label htmlFor="seller-phone" className="mt-6 block text-sm font-semibold text-slate-700">
                Mobile number
              </label>
              <div className="mt-2 flex h-14 items-center rounded-xl border border-slate-300 bg-white transition-shadow focus-within:border-[#11843b] focus-within:ring-2 focus-within:ring-[#11843b]/20">
                <span className="border-r border-slate-200 px-4 text-base font-semibold text-slate-700">
                  {DEFAULT_COUNTRY_CODE}
                </span>
                <input
                  id="seller-phone"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="tel-national"
                  maxLength={10}
                  placeholder="10-digit number"
                  value={phone}
                  onChange={(e) => {
                    const val = e.target.value.replace(/\D/g, "").slice(0, 10);
                    setPhone(val);
                    sessionStorage.setItem("sellerAuthPhone", val);
                  }}
                  className="h-full w-full min-w-0 bg-transparent px-4 text-base font-semibold tracking-wide text-slate-900 outline-none placeholder:font-normal placeholder:tracking-normal placeholder:text-slate-400"
                />
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  setStep("phone");
                  setOtp("");
                  setOtpPhone("");
                }}
                className="-ml-2 -mt-1 flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm font-semibold text-slate-600 hover:bg-slate-100"
              >
                <ArrowLeft className="h-4 w-4" /> Change number
              </button>

              <h1 className="mt-3 text-center text-2xl font-bold text-slate-900">Enter OTP</h1>
              <p className="mt-1 text-center text-sm text-slate-500">
                We sent a {OTP_LENGTH}-digit code to{" "}
                <span className="whitespace-nowrap font-semibold text-slate-800">{maskedPhone}</span>
              </p>

              {/* One real input lies over the boxes, so paste, SMS autofill and backspace just work. */}
              <div className="relative mx-auto mt-6 w-full max-w-[260px]">
                <div className="flex gap-2.5 sm:gap-3" aria-hidden="true">
                  {Array.from({ length: OTP_LENGTH }, (_, index) => (
                    <div
                      key={index}
                      className={`flex h-14 min-w-0 flex-1 items-center justify-center rounded-xl border-2 text-2xl font-bold text-slate-900 transition-colors ${
                        index === Math.min(otp.length, OTP_LENGTH - 1)
                          ? "border-[#11843b] ring-2 ring-[#11843b]/20"
                          : otp[index]
                            ? "border-slate-400"
                            : "border-slate-200"
                      }`}
                    >
                      {otp[index] || ""}
                    </div>
                  ))}
                </div>
                <input
                  type="tel"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  aria-label={`${OTP_LENGTH}-digit OTP`}
                  autoFocus
                  value={otp}
                  onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, OTP_LENGTH))}
                  className="absolute inset-0 h-full w-full cursor-text text-base opacity-0"
                />
              </div>

              <p className="mt-5 text-center text-sm text-slate-500">
                Didn&apos;t get the code?{" "}
                {resendIn > 0 ? (
                  <span className="font-medium text-slate-600">Resend in {resendIn}s</span>
                ) : (
                  <button
                    type="button"
                    onClick={handleSendOtp}
                    disabled={isLoading}
                    className="font-semibold text-[#11843b] hover:underline disabled:opacity-50"
                  >
                    Resend OTP
                  </button>
                )}
              </p>
            </>
          )}

          <button
            type="submit"
            disabled={isSubmitDisabled}
            className="mt-6 flex h-14 w-full items-center justify-center gap-2 rounded-xl bg-[#11843b] text-base font-semibold text-white transition-colors hover:bg-[#0e692f] disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-500"
          >
            {isLoading ? (
              <Loader2 className="h-5 w-5 animate-spin" aria-label="Please wait" />
            ) : step === "phone" ? (
              <>
                Get OTP <ArrowRight className="h-5 w-5" />
              </>
            ) : isRegister ? (
              "Verify & continue"
            ) : (
              "Verify & login"
            )}
          </button>
        </form>
      </main>

      <footer className="mt-auto px-4 pt-8 pb-6 text-center text-xs text-slate-500">
        <p>By continuing, you agree to our</p>
        <nav className="mt-1.5 flex items-center justify-center gap-2 font-semibold text-slate-700">
          <Link to="/seller/terms" className="hover:underline">Terms &amp; Conditions</Link>
          <span className="text-slate-300">•</span>
          <Link to="/seller/privacy" className="hover:underline">Privacy Policy</Link>
          <span className="text-slate-300">•</span>
          <Link to="/seller/support" className="hover:underline">Support</Link>
        </nav>
        <p className="mt-3">&copy; {new Date().getFullYear()} {companyName}</p>
      </footer>
    </div>
  );
}
