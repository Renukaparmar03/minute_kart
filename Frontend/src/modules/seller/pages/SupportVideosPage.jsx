import { useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import SupportVideos from "@/modules/common/components/SupportVideos";
import { sellerApi } from "../services/sellerApi";

export default function SupportVideosPage() {
  const navigate = useNavigate();
  return (
    <div className="space-y-4 pb-24">
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => navigate("/seller/explore")} className="p-1.5 hover:bg-slate-100 rounded-lg" aria-label="Go back">
          <ArrowLeft className="w-6 h-6 text-slate-900" />
        </button>
        <h1 className="text-lg font-bold text-slate-900">Support</h1>
      </div>
      <SupportVideos fetchVideos={sellerApi.getSupportVideos} />
    </div>
  );
}
