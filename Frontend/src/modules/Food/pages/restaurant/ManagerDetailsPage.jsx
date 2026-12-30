import { restaurantAPI } from "@food/api"
import ManagerDetails from "@/modules/common/components/ManagerDetails"

export default function ManagerDetailsPage() {
  return <ManagerDetails fetchManagers={restaurantAPI.getManagers} backPath="/food/restaurant/explore" />
}
