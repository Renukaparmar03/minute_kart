import ManagerDetails from "@/modules/common/components/ManagerDetails";
import { sellerApi } from "../services/sellerApi";

export default function SellerManagerDetails() {
  return <ManagerDetails fetchManagers={sellerApi.getManagers} backPath="/seller/explore" />;
}
