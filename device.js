export class CameraController {
  // 役割: カメラ映像要素とストリーム状態を初期化する。
  constructor(video) {
    this.video = video;
    this.stream = null;
  }

  // 役割: カメラストリームが開始中かを返す。
  get active() {
    return this.stream !== null;
  }

  // 役割: 利用可能な映像入力を列挙して選択欄へ表示する。
  async refreshOptions(select) {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cameras = devices.filter((device) => device.kind === "videoinput");
    const selected = select.value;
    select.replaceChildren();
    cameras.forEach((camera, index) => {
      const option = document.createElement("option");
      option.value = camera.deviceId;
      option.textContent = camera.label || `カメラ ${index + 1}`;
      select.append(option);
    });
    if (!cameras.length) {
      const option = document.createElement("option");
      option.textContent = "カメラが見つかりません";
      select.append(option);
    } else if ([...select.options].some((option) => option.value === selected)) {
      select.value = selected;
    }
    select.disabled = !cameras.length;
    return cameras.length;
  }

  // 役割: 指定カメラを開始し、映像要素へ接続する。
  async start(deviceId) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("UNSUPPORTED_MEDIA");
    }
    this.stop();
    const video = {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30, max: 60 },
    };
    if (deviceId) video.deviceId = { exact: deviceId };
    else video.facingMode = { ideal: "environment" };
    this.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    this.video.srcObject = this.stream;
    await this.video.play();
    return { width: this.video.videoWidth, height: this.video.videoHeight };
  }

  // 役割: カメラの全トラックを停止して映像要素から切り離す。
  stop() {
    if (this.stream) this.stream.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.video.srcObject = null;
  }
}
