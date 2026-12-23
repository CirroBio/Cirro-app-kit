import isNumber from "is-number";
import { greeting } from "greeting";

document.querySelector("#out").textContent = isNumber(1) ? greeting : "";
